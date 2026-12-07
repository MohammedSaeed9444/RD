package app

// The one place that lists allowed status moves ("Conversation and Ticket State Machine").

var conversationMoves = map[string]map[string][]string{
	"open":     {"pending": {"agent"}, "resolved": {"agent"}},
	"pending":  {"open": {"customer", "agent"}, "resolved": {"agent", "timer"}},
	"resolved": {"open": {"customer", "agent"}, "closed": {"timer"}},
	// closed is final: a customer who writes again gets a new, linked conversation
}

var ticketMoves = map[string]map[string][]string{
	"open":        {"in_progress": {"agent"}, "resolved": {"agent"}},
	"in_progress": {"pending": {"agent"}, "resolved": {"agent"}},
	"pending":     {"in_progress": {"agent"}},
	"resolved":    {"open": {"agent"}, "closed": {"timer"}},
}

func canMove(moves map[string]map[string][]string, from, to, actor string) bool {
	for _, a := range moves[from][to] {
		if a == actor {
			return true
		}
	}
	return false
}

var ticketStatusLabel = map[string]string{
	"open": "Open", "in_progress": "In progress", "pending": "Pending", "resolved": "Resolved", "closed": "Closed",
}
