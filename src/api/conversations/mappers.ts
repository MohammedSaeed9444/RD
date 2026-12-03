export function toMessage(r: any) {
  return {
    id: r.id,
    conversationId: r.conversation_id,
    senderType: r.sender_type,
    senderUserId: r.sender_user_id,
    body: r.body,
    isInternal: r.is_internal,
    clientMessageId: r.client_message_id,
    createdAt: r.created_at,
  };
}

export function toConversation(r: any) {
  return {
    id: r.id,
    appId: r.app_id,
    customerId: r.customer_id,
    status: r.status,
    assigneeId: r.assignee_id,
    contactReasonId: r.contact_reason_id ?? null,
    subject: r.subject,
    lastMessageAt: r.last_message_at,
    previousConversationId: r.previous_conversation_id,
    customerLastRead: r.customer_last_read,
    agentLastRead: r.agent_last_read,
    createdAt: r.created_at,
  };
}
