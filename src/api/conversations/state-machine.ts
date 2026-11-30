/**
 * The one place that lists allowed status moves. Follows "Conversation and
 * Ticket State Machine". Nothing writes a status column without going
 * through a table here.
 */
export type Actor = 'agent' | 'customer' | 'rule' | 'timer';

export type ConversationStatus = 'open' | 'pending' | 'resolved' | 'closed';
export type TicketStatus = 'open' | 'in_progress' | 'pending' | 'resolved' | 'closed';

type Moves<S extends string> = Partial<Record<S, Partial<Record<S, Actor[]>>>>;

export const conversationMoves: Moves<ConversationStatus> = {
  open: { pending: ['agent'], resolved: ['agent'] },
  pending: { open: ['customer', 'agent'], resolved: ['agent', 'timer'] },
  resolved: { open: ['customer', 'agent'], closed: ['timer'] },
  // closed is final: a customer who writes again gets a new, linked conversation
};

export const ticketMoves: Moves<TicketStatus> = {
  open: { in_progress: ['agent'], resolved: ['agent'] },
  in_progress: { pending: ['agent'], resolved: ['agent'] },
  pending: { in_progress: ['agent'] },
  resolved: { open: ['agent'], closed: ['timer'] },
};

export function canMove<S extends string>(moves: Moves<S>, from: S, to: S, actor: Actor): boolean {
  return moves[from]?.[to]?.includes(actor) ?? false;
}

export const ticketStatusLabel: Record<TicketStatus, string> = {
  open: 'Open', in_progress: 'In progress', pending: 'Pending', resolved: 'Resolved', closed: 'Closed',
};
