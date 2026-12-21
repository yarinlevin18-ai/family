-- Security lockdown for the no-login album.
--
-- Before: anyone holding the public key could rewrite any column of any photo
-- (url, uploader_name, ...), delete any photo by sending its publicly visible
-- uploader_name, and delete any storage file that no row pointed at.
--
-- After:
--   * New photos are added only through add_photo(), which checks that the url
--     is a Supabase public URL in the photos bucket for a file that really was
--     uploaded here, and
--     returns a secret delete token to the uploading device.
--   * Updates are limited to the columns the UI changes: is_favorite, is_pick,
--     phash.
--   * delete_photo() needs that token. Tokens live in a table the public key
--     cannot read, so they never appear in selects or realtime events.
--   * A storage file can be removed only after delete_photo() released it.
--   * The bucket refuses files over 50 MB and anything but photos and videos.
--
-- Photos uploaded before this migration have no token. They can only be
-- deleted by the owner from the Supabase dashboard (Table editor -> photos,
-- then Storage -> photos for the file).
--
-- Deploy together with the app version that calls add_photo(): older app
-- builds insert directly and will be refused once this runs.

-- 1. Inserts go through add_photo() only ------------------------------------

drop policy if exists "photos public insert" on public.photos;
revoke insert on public.photos from anon, authenticated;
-- No DELETE policy exists either; drop the unused grants too.
revoke delete, truncate, references, trigger on public.photos from anon, authenticated;

-- 2. Updates limited to the columns the UI changes --------------------------

revoke update on public.photos from anon, authenticated;
grant update (is_favorite, is_pick, phash) on public.photos to anon, authenticated;

drop policy if exists "photos public update favorite" on public.photos;
drop policy if exists "photos public update flags" on public.photos;
create policy "photos public update flags"
  on public.photos for update
  to anon, authenticated
  using (true)
  with check (true);

alter table public.photos drop constraint if exists photos_phash_format;
alter table public.photos
  add constraint photos_phash_format
  check (phash is null or phash ~ '^[0-9a-f]{16}$') not valid;

-- 3. Delete tokens and released storage objects (no public access) ----------

create table if not exists public.photo_delete_tokens (
  photo_id uuid primary key references public.photos (id) on delete cascade,
  token_hash bytea not null
);
alter table public.photo_delete_tokens enable row level security;
revoke all on public.photo_delete_tokens from anon, authenticated;

create table if not exists public.photo_released_objects (
  object_name text primary key,
  released_at timestamptz not null default now()
);
alter table public.photo_released_objects enable row level security;
revoke all on public.photo_released_objects from anon, authenticated;

-- 4. add_photo(): validated insert that hands back the delete token ---------

create or replace function public.add_photo(
  p_uploader_name text,
  p_url text,
  p_caption text,
  p_media_type text,
  p_phash text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_object text;
  v_token uuid := gen_random_uuid();
  v_photo public.photos;
begin
  p_uploader_name := btrim(coalesce(p_uploader_name, ''));
  p_caption := nullif(btrim(coalesce(p_caption, '')), '');

  if char_length(p_uploader_name) not between 1 and 40 then
    raise exception 'uploader name must be 1-40 characters';
  end if;
  if p_caption is not null and char_length(p_caption) > 140 then
    raise exception 'caption must be at most 140 characters';
  end if;

  v_object := substring(
    p_url from '^https://[a-z0-9]+\.supabase\.co/storage/v1/object/public/photos/([A-Za-z0-9._-]+)$'
  );
  if v_object is null then
    raise exception 'url must be a file in the photos bucket';
  end if;
  if not exists (
    select 1 from storage.objects o
    where o.bucket_id = 'photos' and o.name = v_object
  ) then
    raise exception 'file was not uploaded';
  end if;
  if exists (
    select 1 from public.photos p
    where substring(p.url from '/object/public/photos/(.*)$') = v_object
  ) then
    raise exception 'file already has a photo';
  end if;

  insert into public.photos (uploader_name, url, caption, media_type, phash)
  values (p_uploader_name, p_url, p_caption, coalesce(p_media_type, 'image'), p_phash)
  returning * into v_photo;

  insert into public.photo_delete_tokens (photo_id, token_hash)
  values (v_photo.id, sha256(convert_to(v_token::text, 'UTF8')));

  return to_jsonb(v_photo) || jsonb_build_object('delete_token', v_token);
end;
$$;

revoke all on function public.add_photo(text, text, text, text, text) from public;
grant execute on function public.add_photo(text, text, text, text, text) to anon, authenticated;

-- 5. delete_photo(): needs the token ----------------------------------------

drop function if exists public.delete_photo(uuid, text);

create or replace function public.delete_photo(p_id uuid, p_token uuid)
returns text
language plpgsql
security definer
set search_path = public
as $$
declare
  v_url text;
  v_object text;
begin
  if p_id is null or p_token is null then
    return null;
  end if;

  delete from public.photos p
  using public.photo_delete_tokens t
  where p.id = p_id
    and t.photo_id = p.id
    and t.token_hash = sha256(convert_to(p_token::text, 'UTF8'))
  returning p.url into v_url;

  if v_url is null then
    return null;
  end if;

  v_object := substring(v_url from '/object/public/photos/(.*)$');
  if v_object is not null then
    insert into public.photo_released_objects (object_name)
    values (v_object)
    on conflict (object_name) do nothing;
  end if;

  -- Storage object path, so the client can remove the file too.
  return v_object;
end;
$$;

revoke all on function public.delete_photo(uuid, uuid) from public;
grant execute on function public.delete_photo(uuid, uuid) to anon, authenticated;

-- 6. Storage deletes only for files delete_photo() released -----------------

create or replace function public.photo_object_released(p_name text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (select 1 from public.photo_released_objects r where r.object_name = p_name)
     and not exists (
       select 1 from public.photos p
       where substring(p.url from '/object/public/photos/(.*)$') = p_name
     );
$$;

revoke all on function public.photo_object_released(text) from public;
grant execute on function public.photo_object_released(text) to anon, authenticated;

drop policy if exists "photos bucket delete orphans" on storage.objects;
drop policy if exists "photos bucket delete released" on storage.objects;
create policy "photos bucket delete released"
  on storage.objects for delete
  to anon, authenticated
  using (bucket_id = 'photos' and public.photo_object_released(name));

-- 7. Bucket limits: 50 MB (as the uploader enforces), photos and videos only.
--    SVG is left out on purpose: it can carry script.

update storage.buckets
set file_size_limit = 52428800,
    allowed_mime_types = array[
      'image/jpeg', 'image/png', 'image/gif', 'image/webp', 'image/avif',
      'image/heic', 'image/heif', 'image/heic-sequence', 'image/heif-sequence',
      'image/bmp', 'image/tiff',
      'video/mp4', 'video/quicktime', 'video/webm', 'video/x-m4v',
      'video/3gpp', 'video/3gpp2', 'video/ogg', 'video/mpeg', 'video/x-matroska'
    ]
where id = 'photos';
