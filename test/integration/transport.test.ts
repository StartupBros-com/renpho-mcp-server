import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { inspect } from "node:util";
import { RenphoApiService } from "../../src/services/renpho-api.js";

const LOGIN = "renpho-aggregation/user/login";
const DEVICES = "renpho-aggregation/device/count";
const CLASSIC = "RenphoHealth/scale/queryAllMeasureDataList";
const BODY = "RenphoHealth/scale/queryBodyCompositionMeasureData";
const ID = "9223372036854775806";
const CANARY = "PRIVATE_CANARY_42";
const key = Buffer.from("ed*wijdi$h6fe3ew");
function encrypted(raw: string) {
  const cipher = crypto.createCipheriv("aes-128-ecb", key, null);
  const data = Buffer.concat([cipher.update(raw), cipher.final()]).toString(
    "base64",
  );
  return Response.json({ code: 101, data });
}
function decrypt(body: unknown): string {
  const decipher = crypto.createDecipheriv("aes-128-ecb", key, null);
  return Buffer.concat([
    decipher.update(JSON.parse(String(body)).encryptData, "base64"),
    decipher.final(),
  ]).toString();
}
type Reply = (raw: string) => Response | Promise<Response>;
function fixture(
  t: TestContext,
  overrides: Record<string, Reply> = {},
  friendId?: string,
) {
  const service = new RenphoApiService(
    "fixture@example.invalid",
    "fixture-password",
    friendId,
  );
  const calls: Array<{
    path: string;
    raw: string;
    method: string | undefined;
    headers: Headers;
  }> = [];
  const routes: Record<string, Reply> = {
    [LOGIN]: () =>
      encrypted(
        `{"login":{"id":${ID},"token":"fixture-token","email":"fixture@example.invalid"}}`,
      ),
    [DEVICES]: () =>
      encrypted(
        `{"scale":[{"userIds":[${ID}],"count":1,"tableName":"fixture_table"}]}`,
      ),
    [CLASSIC]: () => encrypted("[]"),
    [BODY]: () => encrypted("[]"),
    ...overrides,
  };
  t.mock.method(
    globalThis,
    "fetch",
    async (url: unknown, init?: RequestInit) => {
      const path = String(url).replace("https://cloud.renpho.com/", "");
      assert.ok(
        Object.hasOwn(routes, path),
        `Unexpected route: ${String(url)}`,
      );
      const raw = decrypt(init?.body);
      calls.push({
        path,
        raw,
        method: init?.method,
        headers: new Headers(init?.headers),
      });
      if (path !== LOGIN) {
        assert.equal((init?.headers as Record<string, string>).userId, ID);
        assert.equal(
          (init?.headers as Record<string, string>).token,
          "fixture-token",
        );
      }
      return routes[path](raw);
    },
  );
  return { service, calls };
}
function safeError(message: string) {
  return (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.doesNotMatch(
      inspect(error, { showHidden: true }),
      /PRIVATE_CANARY_42/,
    );
    assert.equal(Object.hasOwn(error, "cause"), false);
    assert.equal(error.message, message);
    return true;
  };
}

test("login sends app headers without changing the encrypted payload and reuses the session", async (t) => {
  const { service, calls } = fixture(t);
  const user = await service.getCurrentUser();
  assert.equal(user.id, ID);
  assert.deepEqual(await service.getCurrentUser(), user);
  assert.deepEqual(calls.map(({ path }) => path), [LOGIN, DEVICES]);

  const [login, devices] = calls;
  assert.equal(login.method, "POST");
  assert.equal(login.headers.get("Content-Type"), "application/json");
  assert.equal(login.headers.get("appVersion"), "7.0.0");
  assert.equal(login.headers.get("platform"), "android");
  assert.equal(login.headers.get("appVersion"), devices.headers.get("appVersion"));
  assert.equal(login.headers.get("platform"), devices.headers.get("platform"));
  assert.equal(login.headers.has("token"), false);
  assert.equal(login.headers.has("userId"), false);
  assert.deepEqual(JSON.parse(login.raw), {
    questionnaire: {},
    login: {
      password: "fixture-password",
      areaCode: "US",
      appRevision: "7.0.0",
      cellphoneType: "MCP-Server",
      systemType: "11",
      email: "fixture@example.invalid",
      platform: "android",
    },
    bindingList: { deviceTypes: ["2"] },
  });
});

for (const code of [-114, 104]) {
  test(`login preserves safe error code ${code} without exposing provider details`, async (t) => {
    const { service, calls } = fixture(t, {
      [LOGIN]: () => Response.json({ code, msg: CANARY, data: CANARY }),
    });
    await assert.rejects(
      () => service.getCurrentUser(),
      safeError(`Authentication failed: code=${code}`),
    );
    assert.deepEqual(calls.map(({ path }) => path), [LOGIN]);
  });
}

for (const recent of [false, true]) {
  test(`encrypted classic pagination selects current rows behind foreign rows, recent=${recent}`, async (t) => {
    const count = recent ? 451 : 251;
    const now = Math.floor(Date.now() / 1000);
    const rows = Array.from({ length: count }, (_, i) => ({
      id: String(i),
      timeStamp: now - count + i,
      weight: 72,
      bUserId: i === 0 ? ID : `${ID}1`,
      subUserId: ID,
    }));
    const { service, calls } = fixture(t, {
      [DEVICES]: () =>
        encrypted(
          JSON.stringify({
            scale: [{ userIds: [ID], count, tableName: "fixture_table" }],
          }),
        ),
      [CLASSIC]: (raw) => {
        const { pageNum, pageSize } = JSON.parse(raw);
        return encrypted(
          JSON.stringify(
            rows.slice((pageNum - 1) * pageSize, pageNum * pageSize),
          ),
        );
      },
    });
    const selected = recent
      ? await service.getMeasurements(undefined, now - 86400, 100)
      : [await service.getLatestMeasurement()];
    assert.deepEqual(
      selected.map((row) => row?.id),
      ["0"],
    );
    assert.equal(selected[0]?.user_id, ID);
    assert.deepEqual(
      calls
        .filter(({ path }) => path === CLASSIC)
        .map(({ raw }) => JSON.parse(raw).pageNum),
      recent ? [3, 2, 1] : [2, 1],
    );
  });
}

test("incomplete classic history rejects valid advanced history without caching partial results", async (t) => {
  const { service, calls } = fixture(t, {
    [DEVICES]: () =>
      encrypted(
        `{"scale":[{"userIds":[${ID}],"count":1200,"tableName":"fixture_table"}]}`,
      ),
    [CLASSIC]: (raw) => {
      const { pageNum, pageSize } = JSON.parse(raw);
      return encrypted(
        JSON.stringify(
          Array.from({ length: pageSize }, (_, index) => ({
            id: `classic-${pageNum}-${index}`,
            timeStamp: (pageNum - 1) * pageSize + index,
            weight: 72,
            bUserId: "foreign-user",
            subUserId: ID,
          })),
        ),
      );
    },
    [BODY]: () =>
      encrypted(
        `[{"id":${ID},"bUserId":${ID},"subUserId":${ID},"timeStamp":2000,"weight":72,"smmMass":31}]`,
      ),
  });

  for (let attempt = 1; attempt <= 2; attempt++) {
    await assert.rejects(
      () => service.getLatestMeasurement(),
      /Incomplete classic history/,
    );
    assert.equal((service as any).measurementCache.size, 0);
    assert.equal(calls.filter(({ path }) => path === BODY).length, attempt);
  }
  assert.deepEqual(
    calls
      .filter(({ path }) => path === CLASSIC)
      .map(({ raw }) => JSON.parse(raw).pageNum),
    [6, 5, 4, 3, 2, 6, 5, 4, 3, 2],
  );
});

test("combined encrypted histories retain exact IDs, metadata and reusable session/cache", async (t) => {
  const { service, calls } = fixture(t, {
    [CLASSIC]: () =>
      encrypted(
        `[{"id":${ID},"bUserId":${ID},"subUserId":${ID},"timeStamp":200,"weight":72,"bmi":24,"scaleName":"fixture"}]`,
      ),
    [BODY]: () =>
      encrypted(
        `[{"id":${ID},"bUserId":${ID},"subUserId":${ID},"timeStamp":200,"weight":72,"smmMass":31,"z20HandL":123}]`,
      ),
  });
  const rows = await service.getMeasurements();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, ID);
  assert.equal(rows[0].user_id, ID);
  assert.equal(rows[0].scale_user_id, ID);
  assert.equal(rows[0].bmi, 24);
  assert.equal(rows[0].scale_name, "fixture");
  assert.equal(rows[0].measurement_source, "eightElectrodeWeight");
  assert.deepEqual(rows[0].body_composition, { smmMass: 31, z20HandL: 123 });
  assert.deepEqual(await service.getLatestMeasurement(), rows[0]);
  assert.equal((await service.getCurrentUser()).id, ID);
  // Actual result limits have separate cache entries; repeated latest requests
  // still reuse their bounded entry and the same authenticated session.
  assert.equal(calls.length, 6);
  assert.deepEqual(await service.getLatestMeasurement(), rows[0]);
  assert.equal(calls.length, 6);
  for (const call of calls.filter(
    ({ path }) => path === CLASSIC || path === BODY,
  )) {
    assert.ok(call.raw.includes(`"userIds":[${ID}]`));
    assert.ok(!call.raw.includes(`"${ID}"`));
  }
});

for (const reverse of [false, true]) {
  for (const binding of ["bUserId", "subUserId"] as const) {
    for (const value of [undefined, null, ""]) {
      test(`incomplete ${binding}=${String(value)} never enriches classic identity, reverse=${reverse}`, async (t) => {
        const tables = ["classic_table", "advanced_table"];
        if (reverse) tables.reverse();
        const advanced = {
          id: ID,
          bUserId: ID,
          subUserId: ID,
          timeStamp: 200,
          weight: 72,
          smmMass: 31,
          [binding]: value,
        };
        const { service, calls } = fixture(t, {
          [DEVICES]: () =>
            encrypted(
              JSON.stringify({
                scale: tables.map((tableName) => ({
                  tableName,
                  userIds: [ID],
                  count: 1,
                })),
              }),
            ),
          [CLASSIC]: () =>
            encrypted(
              JSON.parse(calls.at(-1)!.raw).tableName === "classic_table"
                ? `[{"id":${ID},"bUserId":${ID},"subUserId":${ID},"timeStamp":200,"weight":72,"bmi":24}]`
                : "[]",
            ),
          [BODY]: () =>
            encrypted(
              JSON.parse(calls.at(-1)!.raw).tableName === "advanced_table"
                ? JSON.stringify([advanced])
                : "[]",
            ),
        });
        const rows = await service.getMeasurements();
        const classic = rows.find(
          (row) => row.measurement_source === "fourElectrodeWeight",
        );
        assert.ok(classic);
        assert.equal(classic.user_id, ID);
        assert.equal(classic.scale_user_id, ID);
        assert.equal(classic.bmi, 24);
        assert.equal(classic.body_composition, undefined);
        const associated = await (service as any).getAssociatedMeasurements(
          undefined,
          10,
        );
        assert.equal(associated.length, 2);
        const separate = associated.find(
          (row: any) => row.measurement_source === "eightElectrodeWeight",
        );
        assert.equal(separate.body_composition.smmMass, 31);
        assert.equal(
          separate[binding === "bUserId" ? "user_id" : "scale_user_id"],
          value ?? undefined,
        );
      });
    }
  }
}

for (const path of [LOGIN, DEVICES, BODY]) {
  for (const code of [500, CANARY]) {
    test(`${path} redacts error message and validates code ${typeof code}`, async (t) => {
      const { service } = fixture(t, {
        [path]: () => Response.json({ code, msg: CANARY }),
      });
      const prefix =
        path === LOGIN
          ? "Authentication failed"
          : `API call failed for ${path}`;
      await assert.rejects(
        () => service.getMeasurements(),
        safeError(
          `${prefix}: code=${typeof code === "number" ? code : "invalid"}`,
        ),
      );
    });
  }
  for (const value of [null, CANARY, [], 42]) {
    test(`${path} rejects nonobject envelope ${JSON.stringify(value)}`, async (t) => {
      const { service } = fixture(t, { [path]: () => Response.json(value) });
      await assert.rejects(
        () => service.getMeasurements(),
        safeError(`Failed to parse API response from ${path}, status: 200`),
      );
    });
  }
}

for (const path of [LOGIN, DEVICES, CLASSIC]) {
  test(`${path} redacts transport failure details`, async (t) => {
    const { service } = fixture(t, {
      [path]: () => {
        throw new Error(CANARY);
      },
    });
    await assert.rejects(
      () => service.getMeasurements(),
      safeError(`Network error calling ${path}`),
    );
  });
}

for (const raw of ["null", "{}", '{"list":[]}']) {
  test(`body response shape ${raw} is explicit and never cached as partial success`, async (t) => {
    let attempts = 0;
    const { service, calls } = fixture(t, {
      [CLASSIC]: () =>
        encrypted(
          `[{"id":"classic","bUserId":${ID},"timeStamp":100,"weight":72}]`,
        ),
      [BODY]: () => {
        attempts++;
        return encrypted(raw);
      },
    });
    for (let i = 0; i < 2; i++) {
      await assert.rejects(
        () => service.getMeasurements(),
        safeError(
          "Unexpected body composition measurement response (expected array)",
        ),
      );
    }
    assert.equal(attempts, 2);
    assert.equal(calls.filter(({ path }) => path === CLASSIC).length, 2);
    assert.equal(calls.filter(({ path }) => path === LOGIN).length, 1);
  });
}

for (const failure of ["missing data", "unsupported", "network"] as const) {
  test(`body ${failure} stays explicit, without caching partial classic history`, async (t) => {
    let attempts = 0;
    const { service, calls } = fixture(t, {
      [CLASSIC]: () =>
        encrypted(
          `[{"id":"classic","bUserId":${ID},"timeStamp":100,"weight":72}]`,
        ),
      [BODY]: () => {
        attempts++;
        if (failure === "network") throw new Error(CANARY);
        return Response.json(
          failure === "missing data"
            ? { code: 101 }
            : { code: 599, msg: CANARY },
        );
      },
    });
    const message =
      failure === "network"
        ? `Network error calling ${BODY}`
        : `API call failed for ${BODY}: ${failure === "missing data" ? "No data in response" : "code=599"}`;
    for (let i = 0; i < 2; i++)
      await assert.rejects(() => service.getMeasurements(), safeError(message));
    assert.equal(attempts, 2);
    assert.equal(calls.filter(({ path }) => path === CLASSIC).length, 2);
  });
}

for (const withUnbound of [false, true]) {
  test(`foreign bound user cannot enter current-scale fallback; unbound=${withUnbound}`, async (t) => {
    const unbound = withUnbound
      ? `,{"id":"pending","subUserId":${ID},"timeStamp":100,"weight":71}`
      : "";
    const { service } = fixture(t, {
      [BODY]: () =>
        encrypted(
          `[{"id":"foreign","bUserId":"other","subUserId":${ID},"timeStamp":200,"weight":99}${unbound}]`,
        ),
    });
    const rows = await service.getMeasurements();
    assert.deepEqual(
      rows.map(({ id }) => id),
      withUnbound ? ["pending"] : [],
    );
    assert.equal(
      (await service.getLatestMeasurement())?.id ?? null,
      withUnbound ? "pending" : null,
    );
  });
}

const FRIENDS = "RenphoHealth/app/friend/friendsList";
const TREND = "RenphoHealth/app/friend/measure/trendV2";
const FRIEND_ID = "9223372036854775805";
const oneFriend = () =>
  encrypted(
    `{"list":[{"userId":${FRIEND_ID},"accountName":"Sam","email":"${CANARY}"}]}`,
  );

test("friend discovery preserves numeric IDs, projects only safe fields and skips device discovery", async (t) => {
  const { service, calls } = fixture(t, { [FRIENDS]: oneFriend }, "auto");
  assert.deepEqual(await service.listFriends(), [
    { userId: FRIEND_ID, accountName: "Sam" },
  ]);
  assert.deepEqual(
    calls.map((c) => c.path),
    [LOGIN, FRIENDS],
  );
  assert.deepEqual(JSON.parse(calls[1].raw), {
    userId: ID,
    pageNum: 1,
    pageSize: 50,
  });
});

test("the friends list is cached for five minutes and cleared by invalidateCaches", async (t) => {
  let now = Date.parse("2026-03-05T12:00:00Z");
  t.mock.method(Date, "now", () => now);
  const { service, calls } = fixture(
    t,
    {
      [FRIENDS]: oneFriend,
      [TREND]: () => encrypted('{"list":[]}'),
    },
    "auto",
  );
  const friendCalls = () => calls.filter((c) => c.path === FRIENDS).length;
  await service.listFriends();
  await service.getFriendDailyMeasurements(1, ["weight"]);
  assert.equal(friendCalls(), 1);
  now += 5 * 60 * 1000;
  await service.listFriends();
  assert.equal(friendCalls(), 2);
  service.invalidateCaches();
  await service.listFriends();
  assert.equal(friendCalls(), 3);
});

test("friend selection checks the complete list and handles a numeric ID on page two", async (t) => {
  const { service, calls } = fixture(
    t,
    {
      [FRIENDS]: (raw) =>
        JSON.parse(raw).pageNum === 1
          ? encrypted(
              JSON.stringify({
                list: Array.from({ length: 50 }, (_, i) => ({ userId: i + 1 })),
              }),
            )
          : oneFriend(),
      [TREND]: () => encrypted('{"list":[]}'),
    },
    FRIEND_ID,
  );
  assert.deepEqual(
    (await service.getFriendDailyMeasurements(7, ["weight"])).records,
    [],
  );
  assert.deepEqual(
    calls.map((c) => c.path),
    [LOGIN, FRIENDS, FRIENDS, TREND],
  );
  assert.equal(JSON.parse(calls[3].raw).rhFriendId, FRIEND_ID);
});

for (const [mode, list] of [
  ["auto", []],
  ["auto", [{ userId: 1 }, { userId: 2 }]],
  [FRIEND_ID, [{ userId: 1 }]],
] as const) {
  test(`reject missing or ambiguous friend before querying trends: ${mode}, count ${list.length}`, async (t) => {
    const { service, calls } = fixture(
      t,
      {
        [FRIENDS]: () => encrypted(JSON.stringify({ list })),
      },
      mode,
    );
    await assert.rejects(
      () => service.getFriendDailyMeasurements(1),
      /list_friends/,
    );
    assert.deepEqual(
      calls.map((c) => c.path),
      [LOGIN, FRIENDS],
    );
  });
}

for (const offset of [0, 2, -7, 5.5]) {
  test(`signed timezone, independent cursors and sparse daily merge with offset ${offset}`, async (t) => {
    t.mock.method(Date, "now", () => Date.parse("2026-03-05T12:00:00Z"));
    t.mock.method(Date.prototype, "getTimezoneOffset", () => -offset * 60);
    const zone = Number.isInteger(offset) ? offset : 0;
    const sign = zone >= 0 ? "+" + zone : String(zone);
    const point = (day: number, value: number | null, seconds = 0) => ({
      groupDay: "2026-03-0" + day,
      timeStamp: Date.UTC(2026, 2, day, 12) / 1000 + seconds,
      value,
    });
    const pages = {
      weight: [
        [point(4, 71), point(5, 72, 1), point(5, 73)],
        [point(4, 74, -1), point(2, 70), point(1, 69)],
      ],
      bodyfat: [[point(5, 20)], [point(3, 21), point(2, null), point(1, 22)]],
    };
    const { service, calls } = fixture(
      t,
      {
        [FRIENDS]: oneFriend,
        [TREND]: (raw) => {
          const { param, endTime } = JSON.parse(raw);
          return encrypted(
            JSON.stringify({
              list: pages[param as keyof typeof pages][endTime ? 1 : 0],
            }),
          );
        },
      },
      "auto",
    );
    const result = await service.getFriendDailyMeasurements(4, [
      "weight",
      "bodyfat",
      "weight",
    ]);
    assert.deepEqual(result, {
      timeZone: sign,
      records: [
        { day: "2026-03-02", weight: 70 },
        { day: "2026-03-03", bodyfat: 21 },
        { day: "2026-03-04", weight: 71 },
        { day: "2026-03-05", weight: 72, bodyfat: 20 },
      ],
    });
    assert.deepEqual(
      calls.map((c) => c.path),
      [LOGIN, FRIENDS, TREND, TREND, TREND, TREND],
    );
    for (const [index, call] of calls.slice(2).entries()) {
      const param = index < 2 ? "weight" : "bodyfat";
      assert.equal(call.headers.get("timeZone"), sign);
      assert.deepEqual(JSON.parse(call.raw), {
        rhFriendId: FRIEND_ID,
        timeZone: zone,
        param,
        sourceDataType: "",
        timeType: "MONTH",
        endTime:
          index % 2 ? point(param === "weight" ? 4 : 5, 0).timeStamp - 1 : 0,
      });
    }
  });
}

// The day window must come from the signed local offset, not UTC. Each case
// puts UTC and local time on different calendar days, so dropping the shift
// keeps a day that should be excluded or drops one that should be kept.
for (const [offset, now, served, expected] of [
  [
    10,
    "2026-03-05T20:00:00Z",
    ["2026-03-06", "2026-03-05", "2026-03-04"],
    ["2026-03-05", "2026-03-06"],
  ],
  [
    -7,
    "2026-03-05T03:00:00Z",
    ["2026-03-05", "2026-03-04", "2026-03-03", "2026-03-02"],
    ["2026-03-03", "2026-03-04"],
  ],
] as const) {
  test(`the friend day window follows offset ${offset} across UTC midnight`, async (t) => {
    t.mock.method(Date, "now", () => Date.parse(now));
    t.mock.method(Date.prototype, "getTimezoneOffset", () => -offset * 60);
    const list = served.map((groupDay, i) => ({
      groupDay,
      timeStamp: Date.parse(groupDay + "T12:00:00Z") / 1000,
      value: 70 + i,
    }));
    const { service } = fixture(
      t,
      {
        [FRIENDS]: oneFriend,
        [TREND]: () => encrypted(JSON.stringify({ list })),
      },
      "auto",
    );
    const { records } = await service.getFriendDailyMeasurements(2, [
      "weight",
    ]);
    assert.deepEqual(
      records.map(({ day }) => day),
      expected,
    );
  });
}

test("a repeated friend page fails instead of looping or returning partial history", async (t) => {
  t.mock.method(Date, "now", () => Date.parse("2026-03-05T12:00:00Z"));
  const { service, calls } = fixture(
    t,
    {
      [FRIENDS]: oneFriend,
      [TREND]: () =>
        encrypted(
          '{"list":[{"groupDay":"2026-03-04","timeStamp":1772625600,"value":65}]}',
        ),
    },
    FRIEND_ID,
  );
  await assert.rejects(
    () => service.getFriendDailyMeasurements(30),
    /did not advance/,
  );
  assert.equal(calls.filter((c) => c.path === TREND).length, 2);
});

test("a failing second metric rejects the entire friend result without leaking API details", async (t) => {
  const { service } = fixture(
    t,
    {
      [FRIENDS]: oneFriend,
      [TREND]: (raw) =>
        JSON.parse(raw).param === "weight"
          ? encrypted('{"list":[]}')
          : Response.json({ code: 599, msg: CANARY }),
    },
    FRIEND_ID,
  );
  await assert.rejects(
    () => service.getFriendDailyMeasurements(30, ["weight", "bmi"]),
    safeError(`API call failed for ${TREND}: code=599`),
  );
});

for (const path of [FRIENDS, TREND]) {
  test(`reject malformed ${path} without exposing private data`, async (t) => {
    const { service } = fixture(
      t,
      {
        [FRIENDS]: oneFriend,
        [path]: () =>
          encrypted(
            JSON.stringify({ list: [{ userId: CANARY, value: CANARY }] }),
          ),
      },
      "auto",
    );
    await assert.rejects(
      () => service.getFriendDailyMeasurements(30),
      safeError(
        path === FRIENDS
          ? "Invalid Renpho friends list"
          : "Invalid Renpho friend trend",
      ),
    );
  });
}
