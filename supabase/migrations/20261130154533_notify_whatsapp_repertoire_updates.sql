begin;

alter table public.setlists
    add column if not exists whatsapp_repertoire_revision uuid;

alter table public.setlist_scales
    add column if not exists whatsapp_omni_repertoire_revision uuid;

-- Save an edit atomically under the same RLS policies as the ordinary setlist editor.
create or replace function public.save_setlist_repertoire(
    p_setlist_id uuid,
    p_header jsonb,
    p_items jsonb
)
returns uuid
language plpgsql
security invoker
set search_path = ''
as $$
declare
    current_setlist public.setlists%rowtype;
    next_setlist public.setlists%rowtype;
    previous_songs uuid[];
    next_songs uuid[];
    revision uuid;
begin
    select * into current_setlist
    from public.setlists
    where id = p_setlist_id
    for update;

    if not found then
        raise insufficient_privilege using message = 'Setlist not editable';
    end if;

    next_setlist := jsonb_populate_record(current_setlist, p_header);

    select coalesce(array_agg(song_id order by position, id), '{}'::uuid[])
    into previous_songs
    from public.setlist_items
    where setlist_id = p_setlist_id and song_id is not null;

    delete from public.setlist_items where setlist_id = p_setlist_id;

    insert into public.setlist_items (setlist_id, song_id, position, usage_type, media_content)
    select p_setlist_id, item.song_id, item.position, item.usage_type, item.media_content
    from jsonb_populate_recordset(null::public.setlist_items, p_items) as item;

    select coalesce(array_agg(song_id order by position, id), '{}'::uuid[])
    into next_songs
    from public.setlist_items
    where setlist_id = p_setlist_id and song_id is not null;

    if previous_songs is distinct from next_songs then
        revision := gen_random_uuid();
    end if;

    update public.setlists
    set name = next_setlist.name,
        description = next_setlist.description,
        date = next_setlist.date,
        service_time = next_setlist.service_time,
        is_collaborative = next_setlist.is_collaborative,
        updated_at = now(),
        whatsapp_repertoire_revision = coalesce(revision, current_setlist.whatsapp_repertoire_revision)
    where id = p_setlist_id;

    if not found then
        raise insufficient_privilege using message = 'Setlist not editable';
    end if;

    return revision;
end;
$$;

revoke all on function public.save_setlist_repertoire(uuid, jsonb, jsonb) from public, anon;
grant execute on function public.save_setlist_repertoire(uuid, jsonb, jsonb) to authenticated;

commit;
