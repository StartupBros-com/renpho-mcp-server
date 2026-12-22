import {
  type DailyRow,
  FRIEND_METRICS,
  parseFriends,
  parseTrend,
  type FriendMetric,
  type RenphoFriend,
} from "./friend.js";
import crypto from "crypto";
import { LRUCache } from "lru-cache";
import {
  RenphoUser,
  RenphoMeasurement,
  RenphoScaleUser,
  RenphoWeightTrend,
  RenphoBodyComposition,
  RenphoScaleTable,
  RenphoSyncDiagnostics,
  RenphoDeviceCategory,
  RenphoMeasurementDevice,
} from "../types/renpho.js";

const API_BASE = "https://cloud.renpho.com";
const ENCRYPTION_SECRET = "ed*wijdi$h6fe3ew";
const DEFAULT_PAGE_SIZE = 200;
const MAX_MEASUREMENT_SCAN = 1000;

// Only numerical body-composition metrics belong in the public measurement.
// Never copy report IDs, demographics, or third-party synchronization/auth data.
const BODY_COMPOSITION_FIELDS = new Set([
  "z20Body",
  "z20HandL",
  "z20HandR",
  "z20FootL",
  "z20FootR",
  "z100Body",
  "z100HandL",
  "z100HandR",
  "z100FootL",
  "z100FootR",
  "smmMass",
  "smi",
  "bodyScore",
  "bodyType",
  "weightControl",
  "whr",
  "obesityDegree",
  ...["la", "ra", "ll", "rl", "t"].flatMap((segment) =>
    [
      "BodyFatMass",
      "BodyFatStd",
      "BodyFatPct",
      "Muscle",
      "MuscleMass",
      "MuscleStd",
    ].map((metric) => `${segment}${metric}`),
  ),
]);

// Tokenize strings before numbers so digits inside JSON strings stay untouched.
// Keep unsafe integer literals as decimal strings before JSON.parse can round them.
export function parseRenphoJson<T>(raw: string): T {
  return JSON.parse(
    raw.replace(
      /"(?:\\.|[^"\\])*"|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g,
      (token) =>
        /^-?\d+$/.test(token) && !Number.isSafeInteger(Number(token))
          ? JSON.stringify(token)
          : token,
    ),
  ) as T;
}

export function serializeRenphoRequest(body: Record<string, unknown>): string {
  const serialized = JSON.stringify(body);
  if (!Array.isArray(body.userIds)) return serialized;
  const ids = body.userIds.map((id: unknown) => {
    if (typeof id !== "string" || !/^\d+$/.test(id)) {
      throw new Error("RENPHO user IDs must be exact decimal strings");
    }
    return BigInt(id).toString();
  });
  return serialized.replace(
    /"userIds":\[[^\]]*\]/,
    `"userIds":[${ids.join(",")}]`,
  );
}

interface CachedSession {
  token: string;
  userId: string;
  scaleUserIds: string[];
  scaleTables: RenphoScaleTable[];
  deviceCategories: RenphoDeviceCategory[];
  user: RenphoUser;
  expires_at: number;
}

// device/count returns one key per device/data category (scale, girth,
// treadmill, rope, stepCount, ...). Only `scale` is fully handled; the rest
// are surfaced through sync diagnostics so new device types (e.g. MorphoScan)
// are at least visible even before they are supported.
interface DeviceInfo {
  scale?: Array<{
    userIds: Array<string | number>;
    count: number;
    tableName: string;
  }>;
  [category: string]: unknown;
}

const HANDLED_DEVICE_CATEGORIES = new Set(["scale"]);

export function summarizeDeviceCategories(
  raw: Record<string, unknown>,
): RenphoDeviceCategory[] {
  return Object.entries(raw).map(([category, value]) => {
    const handled = HANDLED_DEVICE_CATEGORIES.has(category);

    if (Array.isArray(value)) {
      const tables = value
        .filter(
          (entry): entry is Record<string, unknown> =>
            entry != null && typeof entry === "object",
        )
        .map((entry) => {
          const tableName =
            typeof entry.tableName === "string" ? entry.tableName : null;
          const count = typeof entry.count === "number" ? entry.count : null;
          return tableName
            ? `${tableName}${count != null ? ` (${count} records)` : ""}`
            : JSON.stringify(entry);
        });
      return {
        category,
        handled,
        has_data: value.length > 0,
        detail:
          value.length === 0
            ? "empty list"
            : `${value.length} entries: ${tables.join(", ")}`,
      };
    }

    if (value != null && typeof value === "object") {
      const numericTotal = Object.values(value).some(
        (field) => typeof field === "number" && field > 0,
      );
      return {
        category,
        handled,
        has_data: numericTotal,
        detail: JSON.stringify(value),
      };
    }

    if (typeof value === "number") {
      return { category, handled, has_data: value > 0, detail: String(value) };
    }

    return {
      category,
      handled,
      has_data: value != null,
      detail: String(value),
    };
  });
}

export function aggregateMeasurementDevices(
  measurements: RenphoMeasurement[],
): RenphoMeasurementDevice[] {
  const byDevice = new Map<string, RenphoMeasurementDevice>();

  for (const measurement of measurements) {
    const key = [
      measurement.internal_model,
      measurement.scale_name,
      measurement.mac,
    ]
      .map((part) => part ?? "")
      .join("|");
    const existing = byDevice.get(key);

    if (existing) {
      existing.measurement_count += 1;
      existing.latest_time_stamp = Math.max(
        existing.latest_time_stamp,
        measurement.time_stamp,
      );
    } else {
      byDevice.set(key, {
        internal_model: measurement.internal_model,
        scale_name: measurement.scale_name,
        mac: measurement.mac,
        measurement_count: 1,
        latest_time_stamp: measurement.time_stamp,
      });
    }
  }

  return Array.from(byDevice.values()).sort(
    (a, b) => b.latest_time_stamp - a.latest_time_stamp,
  );
}

interface FamilyMemberResponse {
  id?: string | number;
  email?: string;
  accountName?: string;
  birthday?: string;
  gender?: number;
  height?: number;
  heightUnit?: number;
  weightUnit?: number;
  weightGoal?: number;
  locale?: string;
  areaCode?: string;
  firstName?: string;
  lastName?: string;
}

export class RenphoApiService {
  private email: string;
  private password: string;
  private readonly friendId?: string;
  private sessionCache: CachedSession | null = null;
  private measurementCache: LRUCache<string, RenphoMeasurement[]>;
  private friendsCache: { friends: RenphoFriend[]; at: number } | null = null;

  constructor(email: string, password: string, friendId?: string) {
    this.friendId = friendId;
    this.email = email;
    this.password = password;
    this.measurementCache = new LRUCache<string, RenphoMeasurement[]>({
      max: 100,
      ttl: 5 * 60 * 1000, // 5 minutes
    });
  }

  private encryptAES(content: string): string {
    const cipher = crypto.createCipheriv(
      "aes-128-ecb",
      Buffer.from(ENCRYPTION_SECRET, "utf8"),
      null,
    );
    let encrypted = cipher.update(content, "utf8", "base64");
    encrypted += cipher.final("base64");
    return encrypted;
  }

  private encryptEmptyBytes(): string {
    const cipher = crypto.createCipheriv(
      "aes-128-ecb",
      Buffer.from(ENCRYPTION_SECRET, "utf8"),
      null,
    );
    return Buffer.concat([
      cipher.update(Buffer.from([])),
      cipher.final(),
    ]).toString("base64");
  }

  private decryptAES(encryptedContent: string): string {
    const decipher = crypto.createDecipheriv(
      "aes-128-ecb",
      Buffer.from(ENCRYPTION_SECRET, "utf8"),
      null,
    );
    let decrypted = decipher.update(encryptedContent, "base64", "utf8");
    decrypted += decipher.final("utf8");
    return decrypted;
  }

  private unique<T>(items: T[]): T[] {
    return [...new Set(items)];
  }

  invalidateCaches(): void {
    this.sessionCache = null;
    this.friendsCache = null;
    this.measurementCache.clear();
  }

  private safeApiCode(code: unknown): number | "invalid" {
    return typeof code === "number" && Number.isSafeInteger(code)
      ? code
      : "invalid";
  }

  private async parseApiResponse<T>(
    response: Response,
    path: string,
  ): Promise<T> {
    try {
      const parsed: unknown = await response.json();
      if (
        parsed === null ||
        typeof parsed !== "object" ||
        Array.isArray(parsed)
      ) {
        throw new Error("Expected API response object");
      }
      return parsed as T;
    } catch {
      // Native parser errors can include response data. Keep only safe context.
      throw new Error(
        `Failed to parse API response from ${path}, status: ${response.status}`,
      );
    }
  }

  private parseDecryptedResponse<T>(rawResponse: string, path: string): T {
    try {
      return parseRenphoJson<T>(rawResponse);
    } catch {
      // Do not retain the parser error as a cause: it can contain private data.
      throw new Error(`Failed to parse decrypted API response from ${path}`);
    }
  }

  private async fetchApiResponse(
    path: string,
    init: RequestInit,
  ): Promise<Response> {
    try {
      return await fetch(`${API_BASE}/${path}`, init);
    } catch {
      throw new Error(`Network error calling ${path}`);
    }
  }

  private async postEncryptedRaw(
    path: string,
    session: CachedSession,
    requestBody: Record<string, unknown> | null,
    emptyBody: boolean = false,
    extraHeaders?: Record<string, string>,
  ): Promise<string> {
    const response = await this.fetchApiResponse(path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        token: session.token,
        userId: session.userId,
        appVersion: "7.0.0",
        platform: "android",
        ...extraHeaders,
      },
      body: JSON.stringify({
        encryptData: emptyBody
          ? this.encryptEmptyBytes()
          : this.encryptAES(serializeRenphoRequest(requestBody ?? {})),
      }),
    });

    const responseJson = await this.parseApiResponse<{
      code: number;
      msg?: string;
      data?: string;
    }>(response, path);

    if (responseJson.code !== 101) {
      throw new Error(
        `API call failed for ${path}: code=${this.safeApiCode(responseJson.code)}`,
      );
    }

    if (!responseJson.data) {
      throw new Error(`API call failed for ${path}: No data in response`);
    }

    return this.decryptAES(responseJson.data);
  }

  private async postEncrypted<T>(
    path: string,
    session: CachedSession,
    requestBody: Record<string, unknown> | null,
    emptyBody: boolean = false,
    extraHeaders?: Record<string, string>,
  ): Promise<T> {
    const rawResponse = await this.postEncryptedRaw(
      path,
      session,
      requestBody,
      emptyBody,
      extraHeaders,
    );
    return this.parseDecryptedResponse<T>(rawResponse, path);
  }

  private async authenticate(): Promise<CachedSession> {
    if (this.sessionCache && this.sessionCache.expires_at > Date.now()) {
      return this.sessionCache;
    }

    const loginData = {
      questionnaire: {},
      login: {
        password: this.password,
        areaCode: "US",
        appRevision: "7.0.0",
        cellphoneType: "MCP-Server",
        systemType: "11",
        email: this.email,
        platform: "android",
      },
      bindingList: { deviceTypes: ["2"] },
    };

    const loginResponse = await this.fetchApiResponse(
      "renpho-aggregation/user/login",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          appVersion: "7.0.0",
          platform: "android",
        },
        body: JSON.stringify({
          encryptData: this.encryptAES(JSON.stringify(loginData)),
        }),
      },
    );

    const loginJson = await this.parseApiResponse<{
      code: number;
      msg: string;
      data: string;
    }>(loginResponse, "renpho-aggregation/user/login");

    if (loginJson.code !== 101) {
      throw new Error(
        `Authentication failed: code=${this.safeApiCode(loginJson.code)}`,
      );
    }

    const rawLoginData = this.decryptAES(loginJson.data);
    const userData = this.parseDecryptedResponse<{
      login: Record<string, any>;
    }>(rawLoginData, "renpho-aggregation/user/login");
    const login = userData.login;

    // Extract user ID as string to preserve precision for large integers
    const userId = String(login.id);

    const temporarySession: CachedSession = {
      token: login.token,
      userId,
      scaleUserIds: [],
      scaleTables: [],
      deviceCategories: [],
      user: {
        id: userId,
        email: login.email,
        account_name: login.accountName,
        birthday: login.birthday,
        gender: login.gender,
        height: login.height,
        height_unit: login.heightUnit,
        weight_unit: login.weightUnit,
        weight_goal: login.weightGoal,
        locale: login.locale,
        area_code: login.areaCode,
        first_name: login.firstName,
        last_name: login.lastName,
        measure_last_time: login.measureLastTime,
        measure_last_weight: login.measureLastWeight,
        user_uuid: login.userUuid,
      },
      expires_at: Date.now() + 50 * 60 * 1000,
    };

    if (this.friendId) {
      this.sessionCache = temporarySession;
      return temporarySession;
    }

    const rawDeviceData = await this.postEncryptedRaw(
      "renpho-aggregation/device/count",
      temporarySession,
      null,
      true,
    );
    const deviceData = this.parseDecryptedResponse<DeviceInfo>(
      rawDeviceData,
      "renpho-aggregation/device/count",
    );

    // An account can have device data only in categories this server does not
    // read yet, so an empty `scale` list must not fail the whole session —
    // sync diagnostics still need to run to show where the data lives.
    const scaleTables: RenphoScaleTable[] = (deviceData.scale || []).map(
      (scaleInfo) => ({
        table_name: scaleInfo.tableName,
        count: scaleInfo.count,
        user_ids: (scaleInfo.userIds || []).map(String),
      }),
    );

    const session: CachedSession = {
      ...temporarySession,
      scaleTables,
      deviceCategories: summarizeDeviceCategories(
        deviceData as Record<string, unknown>,
      ),
      scaleUserIds: this.unique(scaleTables.flatMap((scale) => scale.user_ids)),
    };

    this.sessionCache = session;
    return session;
  }

  // Cached like measurements (5 minutes); refresh_data clears it so a newly
  // accepted friend shows up at once.
  async listFriends(): Promise<RenphoFriend[]> {
    if (this.friendsCache && Date.now() - this.friendsCache.at < 5 * 60 * 1000) {
      return this.friendsCache.friends;
    }
    const friends = await this.fetchFriends();
    this.friendsCache = { friends, at: Date.now() };
    return friends;
  }

  private async fetchFriends(): Promise<RenphoFriend[]> {
    const session = await this.authenticate();
    const friends = new Map<string, RenphoFriend>();
    const pageSize = 50;
    for (let pageNum = 1; pageNum <= 20; pageNum++) {
      const data = await this.postEncrypted(
        "RenphoHealth/app/friend/friendsList",
        session,
        { userId: session.userId, pageNum, pageSize },
      );
      const page = parseFriends(data);
      const previousSize = friends.size;
      for (const friend of page) friends.set(friend.userId, friend);
      if (page.length < pageSize) return [...friends.values()];
      if (previousSize === friends.size) break;
    }
    throw new Error("Unable to retrieve the complete friends list");
  }

  async getFriendDailyMeasurements(
    days: number,
    metrics: readonly FriendMetric[] = FRIEND_METRICS,
  ) {
    if (!this.friendId) throw new Error("Friend mode is disabled");
    const friends = await this.listFriends();
    const selected =
      this.friendId === "auto"
        ? friends.length === 1
          ? friends[0]
          : undefined
        : friends.find((friend) => friend.userId === this.friendId);
    if (!selected) {
      throw new Error(
        "Use list_friends and set RENPHO_FRIEND_ID to a linked friend's user ID",
      );
    }

    const session = await this.authenticate();
    // Renpho accepts whole-hour offsets. Use UTC for fractional zones.
    const localHours = -new Date().getTimezoneOffset() / 60;
    const timeZone = Number.isInteger(localHours) ? localHours : 0;
    const offset = timeZone >= 0 ? `+${timeZone}` : String(timeZone);
    const now = Date.now() + timeZone * 3600000;
    const firstDay = new Date(now - (days - 1) * 86400000)
      .toISOString()
      .slice(0, 10);
    const lastDay = new Date(now).toISOString().slice(0, 10);
    const rows = new Map<string, DailyRow>();
    for (const metric of new Set(metrics)) {
      const latest = new Map<string, number>();
      const points = this.getFriendDailyTrend(
        session,
        selected.userId,
        metric,
        timeZone,
        firstDay,
      );
      for await (const { groupDay: day, timeStamp, value } of points) {
        if (day < firstDay || day > lastDay || value === null || value <= 0)
          continue;
        if ((latest.get(day) ?? 0) >= timeStamp) continue;
        latest.set(day, timeStamp);
        const row: DailyRow = rows.get(day) ?? { day };
        row[metric] = value;
        rows.set(day, row);
      }
    }
    const records = [...rows.values()].sort((a, b) =>
      a.day.localeCompare(b.day),
    );
    return { timeZone: offset, records };
  }

  // Each metric covers a different number of days. Advance its own cursor
  // past the oldest timestamp, regardless of the order of returned points.
  private async *getFriendDailyTrend(
    session: CachedSession,
    rhFriendId: string,
    param: FriendMetric,
    timeZone: number,
    firstDay: string,
  ) {
    let endTime = 0;
    for (let page = 0; page < 24; page++) {
      const data = await this.postEncrypted(
        "RenphoHealth/app/friend/measure/trendV2",
        session,
        {
          rhFriendId,
          timeZone,
          param,
          sourceDataType: "",
          timeType: "MONTH",
          endTime,
        },
        false,
        { timeZone: timeZone >= 0 ? `+${timeZone}` : String(timeZone) },
      );
      const points = parseTrend(data);
      if (!points.length) return;
      yield* points;
      if (points.some((point) => point.groupDay <= firstDay)) return;
      const oldest = Math.min(...points.map((point) => point.timeStamp));
      if (oldest <= 1) return;
      if (endTime && oldest > endTime) {
        throw new Error("Friend trend pagination did not advance");
      }
      endTime = oldest - 1;
    }
    throw new Error("Friend trend page limit reached");
  }

  async getCurrentUser(): Promise<RenphoUser> {
    const session = await this.authenticate();
    return session.user;
  }

  async getFamilyMembers(): Promise<RenphoUser[]> {
    const session = await this.authenticate();
    const familyMembers = await this.postEncrypted<
      FamilyMemberResponse[] | { list?: FamilyMemberResponse[] }
    >("RenphoHealth/centerUser/queryFamilyMemberList", session, null, true);

    const members = Array.isArray(familyMembers)
      ? familyMembers
      : familyMembers.list || [];

    return members.map((member) => ({
      id: member.id ? String(member.id) : "",
      email: member.email || "",
      account_name: member.accountName,
      birthday: member.birthday,
      gender: member.gender,
      height: member.height,
      height_unit: member.heightUnit,
      weight_unit: member.weightUnit,
      weight_goal: member.weightGoal,
      locale: member.locale,
      area_code: member.areaCode,
      first_name: member.firstName,
      last_name: member.lastName,
    }));
  }

  async getScaleUsers(): Promise<RenphoScaleUser[]> {
    const session = await this.authenticate();

    return session.scaleTables.flatMap((scaleTable) =>
      scaleTable.user_ids.map((userId, index) => ({
        id: `${scaleTable.table_name}:${userId}`,
        user_id: userId,
        table_name: scaleTable.table_name,
        count: scaleTable.count,
        index,
        method: 0,
      })),
    );
  }

  private async fetchMeasurementPage(
    session: CachedSession,
    tableName: string,
    userIds: string[],
    pageNum: number,
    pageSize: number,
  ): Promise<Array<Record<string, any>>> {
    const rawResponse = await this.postEncryptedRaw(
      "RenphoHealth/scale/queryAllMeasureDataList",
      session,
      {
        pageNum,
        pageSize,
        userIds,
        tableName,
      },
    );

    return this.parseDecryptedResponse<Array<Record<string, any>>>(
      rawResponse,
      "RenphoHealth/scale/queryAllMeasureDataList",
    );
  }

  private async fetchBodyCompositionMeasurements(
    session: CachedSession,
    table: RenphoScaleTable,
    userIds: string[],
  ): Promise<Array<Record<string, any>>> {
    const collected: Array<Record<string, any>> = [];
    // The classic table count is not the MorphoScan count. Scan independently;
    // do not assume a sort order or stop early based on timestamps.
    for (let pageNum = 1; ; pageNum++) {
      const raw = await this.postEncryptedRaw(
        "RenphoHealth/scale/queryBodyCompositionMeasureData",
        session,
        {
          userIds,
          pageSize: "100",
          tableName: table.table_name,
          pageNum: String(pageNum),
        },
      );
      const page = this.parseDecryptedResponse<unknown>(
        raw,
        "RenphoHealth/scale/queryBodyCompositionMeasureData",
      );
      if (!Array.isArray(page)) {
        throw new Error(
          "Unexpected body composition measurement response (expected array)",
        );
      }
      // Probe the page after an exact cap-sized history. Only an empty page
      // proves that a full final page was actually the end of the history.
      if (collected.length + page.length > MAX_MEASUREMENT_SCAN) {
        throw new Error(
          "Incomplete body composition history: scan limit reached before completeness could be established; latest measurement cannot be determined safely",
        );
      }
      collected.push(
        ...page.map((entry) => ({
          ...entry,
          __measurementSource: "eightElectrodeWeight",
        })),
      );
      if (page.length < 100) break;
    }
    return collected;
  }

  private async fetchCombinedMeasurementsForTable(
    session: CachedSession,
    table: RenphoScaleTable,
    userIds: string[],
    limit: number,
    lastAt?: number,
    currentUserOnly: boolean = false,
  ): Promise<Array<Record<string, any>>> {
    const [classic, bodyComposition] = await Promise.all([
      this.fetchMeasurementsForTable(
        session,
        table,
        userIds,
        limit,
        lastAt,
        currentUserOnly,
      ),
      this.fetchBodyCompositionMeasurements(session, table, userIds),
    ]);
    // Source precedence and complementary metadata are merged globally after
    // all tables have been mapped; table order must not decide the winner.
    return [
      ...bodyComposition,
      ...classic.map((entry) => ({
        ...entry,
        __measurementSource: "fourElectrodeWeight",
      })),
    ];
  }

  private async fetchClassicMeasurementsForCurrentUser(
    session: CachedSession,
    table: RenphoScaleTable,
    userIds: string[],
    limit: number,
    lastAt?: number,
  ): Promise<Array<Record<string, any>>> {
    const pageSize = DEFAULT_PAGE_SIZE;
    const totalPages = Math.max(
      1,
      Math.ceil(Math.max(table.count || 0, 0) / pageSize),
    );
    const collected: Array<Record<string, any>> = [];
    const incomplete = () =>
      new Error(
        "Incomplete classic history: current-user selection could not be established within the scan limit",
      );
    const maxPageRequests = Math.ceil(MAX_MEASUREMENT_SCAN / pageSize) + 1;
    let pageRequests = 0;

    // Classic pages are chronological, with the newest page potentially short.
    // Count selected, deduplicated records, not other users' records, toward the
    // result limit. Unbound fallback is only safe after ruling out direct rows.
    for (let pageNum = totalPages; pageNum >= 1; pageNum--) {
      if (
        collected.length >= MAX_MEASUREMENT_SCAN ||
        pageRequests >= maxPageRequests
      )
        throw incomplete();
      pageRequests++;
      const page = await this.fetchMeasurementPage(
        session,
        table.table_name,
        userIds,
        pageNum,
        pageSize,
      );
      if (page.length === 0 && pageNum > 1) throw incomplete();
      if (collected.length + page.length > MAX_MEASUREMENT_SCAN)
        throw incomplete();
      collected.push(...page);
      const current = this.dedupeAndSortMeasurements(
        collected.map((entry) => this.mapMeasurement(entry)),
      ).filter(
        (measurement) =>
          measurement.user_id === session.userId &&
          (!lastAt || measurement.time_stamp >= lastAt),
      );
      if (current.length >= limit || pageNum === 1) return collected;
      if (
        lastAt &&
        page.every(
          (entry) =>
            (typeof entry.timeStamp === "number" ||
              (typeof entry.timeStamp === "string" &&
                entry.timeStamp.trim() !== "")) &&
            Number.isFinite(Number(entry.timeStamp)) &&
            Number(entry.timeStamp) < lastAt,
        )
      ) {
        return collected;
      }
    }
    return collected;
  }

  private async fetchMeasurementsForTable(
    session: CachedSession,
    table: RenphoScaleTable,
    userIds: string[],
    limit: number,
    lastAt?: number,
    currentUserOnly: boolean = false,
  ): Promise<Array<Record<string, any>>> {
    if (currentUserOnly) {
      return this.fetchClassicMeasurementsForCurrentUser(
        session,
        table,
        userIds,
        limit,
        lastAt,
      );
    }
    const pageSize = Math.min(DEFAULT_PAGE_SIZE, Math.max(50, limit));
    const tableCount = Math.max(table.count || 0, 0);
    const totalPages = Math.max(
      1,
      Math.ceil(Math.max(tableCount, pageSize) / pageSize),
    );
    const collected: Array<Record<string, any>> = [];

    if (lastAt) {
      for (let pageNum = totalPages; pageNum >= 1; pageNum--) {
        const page = await this.fetchMeasurementPage(
          session,
          table.table_name,
          userIds,
          pageNum,
          pageSize,
        );
        if (page.length === 0) break;

        collected.push(...page);

        const newestTimestampInPage = Math.max(
          ...page.map((entry) => Number(entry.timeStamp || 0)),
        );
        const recentCount = collected.filter(
          (entry) => Number(entry.timeStamp || 0) >= lastAt,
        ).length;
        if (
          recentCount >= limit ||
          newestTimestampInPage < lastAt ||
          collected.length >= MAX_MEASUREMENT_SCAN
        ) {
          break;
        }
      }

      return collected;
    }

    const pagesNeeded = Math.max(1, Math.ceil(limit / pageSize));
    const startPage = Math.max(1, totalPages - pagesNeeded + 1);

    for (let pageNum = startPage; pageNum <= totalPages; pageNum++) {
      const page = await this.fetchMeasurementPage(
        session,
        table.table_name,
        userIds,
        pageNum,
        pageSize,
      );
      if (page.length === 0) break;
      collected.push(...page);
    }

    return collected;
  }

  private mapMeasurement(m: Record<string, any>): RenphoMeasurement {
    return {
      id: m.__idString || String(m.id),
      measurement_source: m.__measurementSource,
      device_type: m.deviceType,
      display_module_type: m.displayModuleType,
      // Preserve advanced fields under their official API names, without
      // guessing units or flattening segmental measurements into legacy fields.
      body_composition:
        m.__measurementSource === "eightElectrodeWeight"
          ? Object.fromEntries(
              Object.entries(m).filter(
                ([key, value]) =>
                  BODY_COMPOSITION_FIELDS.has(key) && typeof value === "number",
              ),
            )
          : undefined,
      time_stamp: Number(m.timeStamp),
      weight: m.weight,
      bmi: m.bmi,
      bodyfat: m.bodyfat,
      water: m.water,
      muscle: m.muscle,
      bone: m.bone,
      bmr: m.bmr,
      visceral_fat: m.visfat,
      protein: m.protein,
      body_age: m.bodyage,
      subcutaneous_fat: m.subfat,
      skeletal_muscle: m.sinew,
      heart_rate: m.heartRate,
      cardiac_index: m.cardiacIndex,
      resistance: m.resistance,
      fat_free_weight: m.fatFreeWeight,
      metabolic_age: m.bodyage,
      user_id:
        m.__bUserIdString ||
        (m.bUserId != null ? String(m.bUserId) : undefined),
      scale_user_id:
        m.__subUserIdString ||
        (m.subUserId != null ? String(m.subUserId) : undefined),
      mac: m.mac,
      internal_model: m.internalModel,
      scale_name: m.scaleName,
      method: m.method,
      pregnant_flag: undefined,
      sport_flag: m.sportFlag,
      is_auto: m.isAuto,
      is_new: m.isNew,
      invalid_flag: m.invalidFlag,
    };
  }

  private dedupeAndSortMeasurements(
    measurements: RenphoMeasurement[],
  ): RenphoMeasurement[] {
    const groups = new Map<string, RenphoMeasurement[]>();
    for (const measurement of measurements) {
      // IDs alone do not establish identity across tables. Require matching
      // timestamps and weights before considering records to be duplicates.
      const key = JSON.stringify([
        measurement.id,
        measurement.time_stamp,
        measurement.weight,
      ]);
      const group = groups.get(key) || [];
      group.push(measurement);
      groups.set(key, group);
    }

    const merged = Array.from(groups.values()).flatMap((group) => {
      const conflictingBindings = (["user_id", "scale_user_id"] as const).some(
        (key) =>
          new Set(group.map((m) => m[key]).filter((value) => value != null))
            .size > 1,
      );
      // Enrichment requires complete, consistent ownership on every record.
      // Missing bindings cannot inherit another record's identity or metrics.
      if (
        conflictingBindings ||
        group.some(
          (m) =>
            !m.user_id ||
            !m.scale_user_id ||
            !Number.isFinite(m.time_stamp) ||
            !Number.isFinite(m.weight) ||
            !m.id ||
            m.id === "undefined",
        )
      )
        return group;

      const ordered = [...group].sort(
        (a, b) =>
          Number(a.measurement_source === "eightElectrodeWeight") -
          Number(b.measurement_source === "eightElectrodeWeight"),
      );
      return [
        ordered.reduce((result, m) => {
          const present = Object.fromEntries(
            Object.entries(m).filter(([, value]) => value != null),
          );
          return {
            ...result,
            ...present,
            body_composition:
              result.body_composition || m.body_composition
                ? { ...result.body_composition, ...m.body_composition }
                : undefined,
          } as RenphoMeasurement;
        }, {} as RenphoMeasurement),
      ];
    });
    return merged.sort((a, b) => b.time_stamp - a.time_stamp);
  }

  private selectMeasurementsForCurrentUser(
    measurements: RenphoMeasurement[],
    session: CachedSession,
  ): RenphoMeasurement[] {
    const directlyBound = measurements.filter(
      (measurement) => measurement.user_id === session.userId,
    );
    if (directlyBound.length > 0) {
      return directlyBound;
    }

    // A shared scale does not override an explicit binding to another account.
    return measurements.filter(
      (measurement) =>
        measurement.user_id == null &&
        measurement.scale_user_id === session.scaleUserIds[0],
    );
  }

  private async getAssociatedMeasurements(
    lastAt?: number,
    limit: number = 100,
    currentUserOnly: boolean = false,
  ): Promise<RenphoMeasurement[]> {
    const session = await this.authenticate();
    const cacheKey = `associated-measurements-${lastAt || "all"}-${limit}-${currentUserOnly}`;
    const cached = this.measurementCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    const perTableLimit = currentUserOnly ? limit : Math.max(limit, 50);
    const rawResults = await Promise.all(
      session.scaleTables.map((scaleTable) =>
        this.fetchCombinedMeasurementsForTable(
          session,
          scaleTable,
          scaleTable.user_ids,
          perTableLimit,
          lastAt,
          currentUserOnly,
        ),
      ),
    );

    let measurements = this.dedupeAndSortMeasurements(
      rawResults.flat().map((entry) => this.mapMeasurement(entry)),
    );

    if (lastAt) {
      measurements = measurements.filter(
        (measurement) => measurement.time_stamp >= lastAt,
      );
    }

    if (currentUserOnly) {
      measurements = this.selectMeasurementsForCurrentUser(
        measurements,
        session,
      );
    }
    measurements = measurements.slice(0, limit);

    this.measurementCache.set(cacheKey, measurements);
    return measurements;
  }

  async getMeasurements(
    userId?: string,
    lastAt?: number,
    limit: number = 100,
  ): Promise<RenphoMeasurement[]> {
    const session = await this.authenticate();

    if (session.scaleTables.length === 0) {
      throw new Error(
        "No scale devices found. Run get_sync_diagnostics to inspect the raw device categories reported for this account.",
      );
    }

    if (!userId) {
      const associatedMeasurements = await this.getAssociatedMeasurements(
        lastAt,
        limit,
        true,
      );
      return associatedMeasurements.slice(0, limit);
    }

    const cacheKey = `measurements-${userId}-${lastAt || "all"}-${limit}`;
    const cached = this.measurementCache.get(cacheKey);
    if (cached) {
      return cached;
    }

    const candidateTables = session.scaleTables.filter((scaleTable) =>
      scaleTable.user_ids.includes(userId),
    );
    const tablesToQuery =
      candidateTables.length > 0 ? candidateTables : session.scaleTables;

    const rawResults = await Promise.all(
      tablesToQuery.map((scaleTable) =>
        this.fetchCombinedMeasurementsForTable(
          session,
          scaleTable,
          [userId],
          Math.max(limit, 50),
          lastAt,
        ),
      ),
    );

    let measurements = this.dedupeAndSortMeasurements(
      rawResults.flat().map((entry) => this.mapMeasurement(entry)),
    );

    if (lastAt) {
      measurements = measurements.filter(
        (measurement) => measurement.time_stamp >= lastAt,
      );
    }

    if (measurements.length > limit) {
      measurements = measurements.slice(0, limit);
    }

    this.measurementCache.set(cacheKey, measurements);
    return measurements;
  }

  async getLatestMeasurement(): Promise<RenphoMeasurement | null> {
    const measurements = await this.getMeasurements(undefined, undefined, 1);
    return measurements.length > 0 ? measurements[0] : null;
  }

  async getBodyComposition(): Promise<RenphoBodyComposition | null> {
    const measurement = await this.getLatestMeasurement();
    if (!measurement) return null;

    const user = await this.getCurrentUser();
    const isMale = user.gender === 1;

    return {
      measurement,
      formatted: {
        weight: `${measurement.weight?.toFixed(1) || "N/A"} kg`,
        bmi: measurement.bmi?.toFixed(1) || "N/A",
        bodyfat: `${measurement.bodyfat?.toFixed(1) || "N/A"}%`,
        muscle: `${measurement.muscle?.toFixed(1) || "N/A"}%`,
        water: `${measurement.water?.toFixed(1) || "N/A"}%`,
        bone: `${measurement.bone?.toFixed(2) || "N/A"} kg`,
        visceral_fat: measurement.visceral_fat?.toString() || "N/A",
        metabolic_age:
          measurement.metabolic_age?.toString() ||
          measurement.body_age?.toString() ||
          "N/A",
        bmr: `${measurement.bmr?.toFixed(0) || "N/A"} kcal`,
        protein: `${measurement.protein?.toFixed(1) || "N/A"}%`,
        subcutaneous_fat: `${measurement.subcutaneous_fat?.toFixed(1) || "N/A"}%`,
        skeletal_muscle: `${measurement.skeletal_muscle?.toFixed(1) || "N/A"}%`,
        heart_rate: measurement.heart_rate
          ? `${measurement.heart_rate} bpm`
          : "N/A",
      },
      classifications: {
        bmi_category: this.classifyBMI(measurement.bmi),
        bodyfat_category: this.classifyBodyFat(measurement.bodyfat, isMale),
        visceral_fat_category: this.classifyVisceralFat(
          measurement.visceral_fat,
        ),
      },
    };
  }

  async getWeightTrend(days: number = 30): Promise<RenphoWeightTrend | null> {
    const startTimestamp = Math.floor(
      (Date.now() - days * 24 * 60 * 60 * 1000) / 1000,
    );
    const measurements = await this.getMeasurements(
      undefined,
      startTimestamp,
      500,
    );

    if (measurements.length === 0) return null;

    const sorted = [...measurements].sort(
      (a, b) => a.time_stamp - b.time_stamp,
    );
    const weights = sorted
      .map((m) => m.weight)
      .filter(
        (w): w is number => typeof w === "number" && Number.isFinite(w) && w > 0,
      );

    if (weights.length === 0) return null;

    const startWeight = weights[0];
    const endWeight = weights[weights.length - 1];
    const change = endWeight - startWeight;
    const changePercent = (change / startWeight) * 100;
    const minWeight = Math.min(...weights);
    const maxWeight = Math.max(...weights);
    const avgWeight = weights.reduce((a, b) => a + b, 0) / weights.length;

    return {
      period: `${days} days`,
      start_weight: startWeight,
      end_weight: endWeight,
      change,
      change_percent: changePercent,
      min_weight: minWeight,
      max_weight: maxWeight,
      avg_weight: avgWeight,
      measurement_count: weights.length,
    };
  }

  async getSyncDiagnostics(days: number = 7): Promise<RenphoSyncDiagnostics> {
    const session = await this.authenticate();
    const startTimestamp = Math.floor(
      (Date.now() - days * 24 * 60 * 60 * 1000) / 1000,
    );
    const [familyMembers, associatedMeasurements] = await Promise.all([
      this.getFamilyMembers().catch(() => []),
      this.getAssociatedMeasurements(startTimestamp, 50),
    ]);

    const visibleMeasurements = this.selectMeasurementsForCurrentUser(
      associatedMeasurements,
      session,
    );
    const visibleLatestMeasurement = visibleMeasurements[0] || null;
    const latestAssociatedMeasurement = associatedMeasurements[0] || null;
    const hiddenAssociatedMeasurements = associatedMeasurements
      .filter(
        (measurement) =>
          !visibleMeasurements.some((visible) => visible.id === measurement.id),
      )
      .slice(0, 5);

    const latestMeasurementAgeHours = visibleLatestMeasurement
      ? (Date.now() / 1000 - visibleLatestMeasurement.time_stamp) / 3600
      : undefined;

    const deviceCategories = session.deviceCategories ?? [];

    return {
      user: session.user,
      family_members: familyMembers,
      scale_tables: session.scaleTables,
      device_categories: deviceCategories,
      unhandled_device_categories_with_data: deviceCategories.filter(
        (category) => !category.handled && category.has_data,
      ),
      measurement_devices: aggregateMeasurementDevices(associatedMeasurements),
      visible_latest_measurement: visibleLatestMeasurement,
      latest_associated_measurement: latestAssociatedMeasurement,
      hidden_associated_measurements: hiddenAssociatedMeasurements,
      latest_measurement_age_hours: latestMeasurementAgeHours,
    };
  }

  private classifyBMI(bmi?: number): string {
    if (!bmi) return "Unknown";
    if (bmi < 18.5) return "Underweight";
    if (bmi < 25) return "Normal";
    if (bmi < 30) return "Overweight";
    return "Obese";
  }

  private classifyBodyFat(bodyfat?: number, isMale: boolean = true): string {
    if (!bodyfat) return "Unknown";
    if (isMale) {
      if (bodyfat < 6) return "Essential";
      if (bodyfat < 14) return "Athletes";
      if (bodyfat < 18) return "Fitness";
      if (bodyfat < 25) return "Average";
      return "Obese";
    } else {
      if (bodyfat < 14) return "Essential";
      if (bodyfat < 21) return "Athletes";
      if (bodyfat < 25) return "Fitness";
      if (bodyfat < 32) return "Average";
      return "Obese";
    }
  }

  private classifyVisceralFat(level?: number): string {
    if (!level) return "Unknown";
    if (level <= 9) return "Healthy";
    if (level <= 14) return "High";
    return "Very High";
  }
}
