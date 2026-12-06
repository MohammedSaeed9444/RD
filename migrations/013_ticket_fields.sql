-- Ticket details for ride-hailing support: why (a contact reason), who it is
-- about (driver or customer), where, which ride, and the people's IDs in the
-- company's own systems. The note uses the existing description column.
alter table tickets
  add column contact_reason_id uuid,
  add column user_type text check (user_type in ('driver', 'customer')),
  add column city text check (length(city) <= 100),
  add column ride_id text check (length(ride_id) <= 100),
  add column customer_ref text check (length(customer_ref) <= 100),
  add column driver_ref text check (length(driver_ref) <= 100),
  add constraint tickets_contact_reason_fk
    foreign key (workspace_id, contact_reason_id) references contact_reasons(workspace_id, id);

create index tickets_ride_idx on tickets (workspace_id, ride_id) where ride_id is not null;
