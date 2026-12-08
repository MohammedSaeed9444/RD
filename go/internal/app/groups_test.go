package app

import "testing"

// Chats go to their group's agents; moving a chat to another group hands it to that group.
func TestChatGroupsRouteChats(t *testing.T) {
	tm := newTeam(t, 2)
	captainAgent, customerAgent := tm.staff[0], tm.staff[1]
	ids := map[string]string{}
	for _, g := range expect(t, call(t, "GET", "/v1/groups", opts{token: tm.leader.token}), 200).Body.([]any) {
		ids[str(g, "name")] = str(g, "id")
	}
	if len(ids) != 5 || ids["Captain"] == "" || ids["Customer"] == "" || ids["Quality Group"] == "" || ids["Emergency Group"] == "" || ids["Payment Group"] == "" {
		t.Fatal("a new workspace should start with Captain, Customer, Quality, Emergency and Payment groups:", ids)
	}
	// The test app is a web app, so its new chats start in Customer; send them to Captain instead.
	expect(t, call(t, "PATCH", "/v1/groups/"+ids["Captain"], opts{token: tm.leader.token,
		body: map[string]any{"memberIds": []string{captainAgent.id}, "appIds": []string{tm.app.id}}}), 200)
	expect(t, call(t, "PATCH", "/v1/groups/"+ids["Customer"], opts{token: tm.leader.token,
		body: map[string]any{"memberIds": []string{customerAgent.id}}}), 200)
	// Only admins manage groups.
	expect(t, call(t, "POST", "/v1/groups", opts{token: captainAgent.token, body: map[string]any{"name": "Nope"}}), 403)

	// Only the customer agent is free, but the chat is a Captain chat: it waits.
	tm.available(t, customerAgent, true)
	id := tm.chat(t)
	conv := func() any { return expect(t, call(t, "GET", "/v1/conversations/"+id, opts{token: tm.leader.token}), 200).Body }
	if got := get(conv(), "assigneeId"); got != nil {
		t.Fatal("a Captain chat went to a Customer agent:", got)
	}
	if got := str(conv(), "groupId"); got != ids["Captain"] {
		t.Fatal("new chat group:", got)
	}
	tm.available(t, captainAgent, true)
	if got := get(conv(), "assigneeId"); got != captainAgent.id {
		t.Fatal("the Captain agent did not get the waiting Captain chat:", got)
	}

	// Another agent cannot move someone else's chat.
	expect(t, call(t, "POST", "/v1/conversations/"+id+"/group", opts{token: customerAgent.token, body: map[string]any{"groupId": ids["Quality Group"]}}), 403)
	// A Captain chat never becomes a Customer chat, not even by way of another group.
	expect(t, call(t, "POST", "/v1/conversations/"+id+"/group", opts{token: captainAgent.token, body: map[string]any{"groupId": ids["Customer"]}}), 409)
	expect(t, call(t, "PATCH", "/v1/groups/"+ids["Quality Group"], opts{token: tm.leader.token,
		body: map[string]any{"memberIds": []string{customerAgent.id}}}), 200)
	// Its own agent moves it to Quality: it goes to the Quality agent.
	expect(t, call(t, "POST", "/v1/conversations/"+id+"/group", opts{token: captainAgent.token, body: map[string]any{"groupId": ids["Quality Group"]}}), 200)
	c := conv()
	if str(c, "groupId") != ids["Quality Group"] || get(c, "assigneeId") != customerAgent.id {
		t.Fatal("after the move:", get(c, "groupId"), get(c, "assigneeId"))
	}
	expect(t, call(t, "POST", "/v1/conversations/"+id+"/group", opts{token: customerAgent.token, body: map[string]any{"groupId": ids["Customer"]}}), 409)
	moved := false
	for _, e := range get(c, "events").([]any) {
		if str(e, "kind") == "group_changed" && str(e, "data", "to") == "Quality Group" {
			moved = true
		}
	}
	if !moved {
		t.Fatal("the move is not in the chat's activity")
	}

	// A group nobody works is open to everyone: the chat stays with its agent.
	pay := str(expect(t, call(t, "POST", "/v1/groups", opts{token: tm.leader.token, body: map[string]any{"name": "Payments"}}), 201).Body, "id")
	expect(t, call(t, "POST", "/v1/groups", opts{token: tm.leader.token, body: map[string]any{"name": "payments"}}), 409)
	expect(t, call(t, "POST", "/v1/conversations/"+id+"/group", opts{token: customerAgent.token, body: map[string]any{"groupId": pay}}), 200)
	if got := get(conv(), "assigneeId"); got != customerAgent.id {
		t.Fatal("a chat in an empty group lost its agent:", got)
	}
	// Deleting a group leaves its chats without one.
	expect(t, call(t, "DELETE", "/v1/groups/"+pay, opts{token: tm.leader.token}), 200)
	if got := get(conv(), "groupId"); got != nil {
		t.Fatal("chat still in a deleted group:", got)
	}
}
