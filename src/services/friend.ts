import { z } from "zod";

export const FRIEND_METRICS = [
  "weight",
  "bodyfat",
  "water",
  "muscle",
  "bone",
  "visfat",
  "bmr",
  "bmi",
] as const;
export type FriendMetric = (typeof FRIEND_METRICS)[number];

const friendsPage = z.object({
  list: z.array(
    z.object({
      userId: z
        .union([z.string().regex(/^[1-9]\d*$/), z.int().positive()])
        .transform(String),
      accountName: z.string().nullish(),
    }),
  ),
});
const trendPage = z.object({
  list: z.array(
    z.object({
      groupDay: z.iso.date(),
      timeStamp: z.int().positive().max(9999999999),
      value: z.number().nullable(),
    }),
  ),
});

export type RenphoFriend = z.infer<typeof friendsPage>["list"][number];
type Point = z.infer<typeof trendPage>["list"][number];
export type DailyRow = { day: string } & Partial<Record<FriendMetric, number>>;

export function parseFriends(data: unknown): RenphoFriend[] {
  const page = friendsPage.safeParse(data);
  if (!page.success) throw new Error("Invalid Renpho friends list");
  return page.data.list;
}

export function parseTrend(data: unknown): Point[] {
  const page = trendPage.safeParse(data);
  if (!page.success) throw new Error("Invalid Renpho friend trend");
  return page.data.list;
}
