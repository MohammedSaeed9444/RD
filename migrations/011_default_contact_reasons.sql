-- Give every workspace that has no contact reasons the three starting ones,
-- so agents are asked for a reason when they resolve. Admins can change them in Settings.
insert into contact_reasons (id, workspace_id, name)
select gen_random_uuid(), w.id, d.name
from workspaces w
cross join (values ('Technical problem'), ('Account or sign-in issue'), ('General question')) as d(name)
where not exists (select 1 from contact_reasons r where r.workspace_id = w.id);
