import { and, eq } from "drizzle-orm";
import { db, messengerConversationParticipants } from "@workspace/db";

/** Return true if userId is a participant of convId. */
export async function isParticipant(
  convId: number,
  userId: number,
): Promise<boolean> {
  const rows = await db
    .select({ id: messengerConversationParticipants.id })
    .from(messengerConversationParticipants)
    .where(
      and(
        eq(messengerConversationParticipants.conversationId, convId),
        eq(messengerConversationParticipants.userId, userId),
      ),
    )
    .limit(1);
  return rows.length > 0;
}
