package app

import "testing"

func groupIDs(t *testing.T, token string) (map[string]string, map[string][]any) {
	t.Helper()
	ids, apps := map[string]string{}, map[string][]any{}
	for _, g := range expect(t, call(t, "GET", "/v1/groups", opts{token: token}), 200).Body.([]any) {
		ids[str(g, "name")] = str(g, "id")
		apps[str(g, "name")] = get(g, "appIds").([]any)
	}
	return ids, apps
}

// Chats go to their group's agents; moving a chat to another group hands it to that group.
func TestChatGroupsRouteChats(t *testing.T) {
	tm := newTeam(t, 2)
	qualityAgent, emergencyAgent := tm.staff[0], tm.staff[1]
	ids, _ := groupIDs(t, tm.leader.token)
	if len(ids) != 5 || ids["Captain"] == "" || ids["Customer"] == "" || ids["Quality Group"] == "" || ids["Emergency Group"] == "" || ids["Payment Group"] == "" {
		t.Fatal("a new workspace should start with Captain, Customer, Quality, Emergency and Payment groups:", ids)
	}
	// The test app is a customers' app, so its new chats start in Customer; send them to Quality instead.
	expect(t, call(t, "PATCH", "/v1/groups/"+ids["Quality Group"], opts{token: tm.leader.token,
		body: map[string]any{"memberIds": []string{qualityAgent.id}, "appIds": []string{tm.app.id}}}), 200)
	expect(t, call(t, "PATCH", "/v1/groups/"+ids["Emergency Group"], opts{token: tm.leader.token,
		body: map[string]any{"memberIds": []string{emergencyAgent.id}}}), 200)
	// Only admins manage groups.
	expect(t, call(t, "POST", "/v1/groups", opts{token: qualityAgent.token, body: map[string]any{"name": "Nope"}}), 403)

	// Only the emergency agent is free, but the chat is a Quality chat: it waits.
	tm.available(t, emergencyAgent, true)
	id := tm.chat(t)
	conv := func() any { return expect(t, call(t, "GET", "/v1/conversations/"+id, opts{token: tm.leader.token}), 200).Body }
	if got := get(conv(), "assigneeId"); got != nil {
		t.Fatal("a Quality chat went to an Emergency agent:", got)
	}
	if got := str(conv(), "groupId"); got != ids["Quality Group"] {
		t.Fatal("new chat group:", got)
	}
	tm.available(t, qualityAgent, true)
	if got := get(conv(), "assigneeId"); got != qualityAgent.id {
		t.Fatal("the Quality agent did not get the waiting Quality chat:", got)
	}

	// Another agent cannot move someone else's chat.
	expect(t, call(t, "POST", "/v1/conversations/"+id+"/group", opts{token: emergencyAgent.token, body: map[string]any{"groupId": ids["Emergency Group"]}}), 403)
	// A customer's chat never goes to Captain.
	expect(t, call(t, "POST", "/v1/conversations/"+id+"/group", opts{token: qualityAgent.token, body: map[string]any{"groupId": ids["Captain"]}}), 409)
	// Its own agent escalates it to Emergency: it goes to the Emergency agent.
	expect(t, call(t, "POST", "/v1/conversations/"+id+"/group", opts{token: qualityAgent.token, body: map[string]any{"groupId": ids["Emergency Group"]}}), 200)
	c := conv()
	if str(c, "groupId") != ids["Emergency Group"] || get(c, "assigneeId") != emergencyAgent.id {
		t.Fatal("after the move:", get(c, "groupId"), get(c, "assigneeId"))
	}
	moved := false
	for _, e := range get(c, "events").([]any) {
		if str(e, "kind") == "group_changed" && str(e, "data", "to") == "Emergency Group" {
			moved = true
		}
	}
	if !moved {
		t.Fatal("the move is not in the chat's activity")
	}

	// A group nobody works is open to everyone: the chat stays with its agent.
	expect(t, call(t, "POST", "/v1/conversations/"+id+"/group", opts{token: emergencyAgent.token, body: map[string]any{"groupId": ids["Payment Group"]}}), 200)
	if got := get(conv(), "assigneeId"); got != emergencyAgent.id {
		t.Fatal("a chat in an empty group lost its agent:", got)
	}
	expect(t, call(t, "POST", "/v1/groups", opts{token: tm.leader.token, body: map[string]any{"name": "payment group"}}), 409)
	// Deleting a group leaves its chats without one.
	expect(t, call(t, "DELETE", "/v1/groups/"+ids["Payment Group"], opts{token: tm.leader.token}), 200)
	if got := get(conv(), "groupId"); got != nil {
		t.Fatal("chat still in a deleted group:", got)
	}
}

// New driver chats start in Quality, and a driver's chat never goes to Customer.
func TestDriverChatsStartInQuality(t *testing.T) {
	tm := newTeam(t, 1)
	r := expect(t, call(t, "POST", "/v1/apps", opts{token: tm.leader.token, body: map[string]any{"name": "Driver", "platform": "web", "allowedDomains": []string{"host.test"}}}), 201)
	tm.app = webApp{id: str(r.Body, "app", "id"), widgetKey: str(r.Body, "app", "widgetKey"), kid: str(r.Body, "signingKey", "kid"), secret: str(r.Body, "signingKey", "secret")}
	ids, apps := groupIDs(t, tm.leader.token)
	if len(apps["Quality Group"]) != 1 || apps["Quality Group"][0] != tm.app.id {
		t.Fatal("the driver app's chats should start in Quality:", apps)
	}
	id := tm.chat(t)
	conv := expect(t, call(t, "GET", "/v1/conversations/"+id, opts{token: tm.leader.token}), 200).Body
	if str(conv, "groupId") != ids["Quality Group"] {
		t.Fatal("new driver chat group:", str(conv, "groupId"))
	}
	expect(t, call(t, "POST", "/v1/conversations/"+id+"/group", opts{token: tm.leader.token, body: map[string]any{"groupId": ids["Customer"]}}), 409)
	expect(t, call(t, "POST", "/v1/conversations/"+id+"/group", opts{token: tm.leader.token, body: map[string]any{"groupId": ids["Emergency Group"]}}), 200)
	expect(t, call(t, "POST", "/v1/conversations/"+id+"/group", opts{token: tm.leader.token, body: map[string]any{"groupId": ids["Captain"]}}), 200)
}

// An agent in no group who moves a chat to a group with its own agents hands it to them.
func TestMoveToStaffedGroupLeavesTheInbox(t *testing.T) {
	tm := newTeam(t, 2)
	frontline, lostItems := tm.staff[0], tm.staff[1]
	r := expect(t, call(t, "POST", "/v1/groups", opts{token: tm.leader.token, body: map[string]any{"name": "Lost and found"}}), 201)
	lost := str(r.Body, "id")
	expect(t, call(t, "PATCH", "/v1/groups/"+lost, opts{token: tm.leader.token, body: map[string]any{"memberIds": []string{lostItems.id}}}), 200)
	tm.available(t, frontline, true)
	id := tm.chat(t)
	if got := tm.assignee(t, id); got != frontline.id {
		t.Fatal("the chat should start with the front-line agent:", got)
	}
	// The lost-items agent is away: the chat leaves the front-line agent and waits for them.
	expect(t, call(t, "POST", "/v1/conversations/"+id+"/group", opts{token: frontline.token, body: map[string]any{"groupId": lost}}), 200)
	if got := tm.assignee(t, id); got != nil {
		t.Fatal("the chat stayed with an agent outside the group:", got)
	}
	tm.available(t, lostItems, true)
	if got := tm.assignee(t, id); got != lostItems.id {
		t.Fatal("the lost-items agent did not get the chat:", got)
	}
	// A chat moved to Lost and found never goes to the front-line agent, even when only they are free.
	tm.available(t, lostItems, false)
	id2 := tm.chat(t)
	expect(t, call(t, "POST", "/v1/conversations/"+id2+"/group", opts{token: tm.leader.token, body: map[string]any{"groupId": lost}}), 200)
	if got := tm.assignee(t, id2); got != nil {
		t.Fatal("a Lost and found chat went to someone outside the group:", got)
	}
}
