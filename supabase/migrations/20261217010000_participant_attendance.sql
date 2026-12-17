-- 참여자 출석 세션(회차) 및 출석 기록 테이블
-- 정책: 출석(present) / 결석(absent) 전용, 선택적 4자리 현장 인증코드

create table if not exists public.attendance_sessions (
  id text primary key,
  company_id text not null references public.companies (id) on delete cascade,
  session_date date not null,
  week_number integer not null check (week_number >= 1),
  title text not null default '',
  status text not null default 'open' check (status in ('open', 'closed')),
  checkin_code text not null default '' check (checkin_code = '' or checkin_code ~ '^[0-9]{4}$'),
  opened_at timestamptz not null default now(),
  closed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, company_id)
);

create index if not exists attendance_sessions_company_date_idx
  on public.attendance_sessions (company_id, session_date, created_at);

drop trigger if exists attendance_sessions_set_updated_at on public.attendance_sessions;
create trigger attendance_sessions_set_updated_at
before update on public.attendance_sessions
for each row execute function public.set_updated_at();

alter table public.attendance_sessions enable row level security;

revoke all on table public.attendance_sessions from anon, authenticated;
grant all on table public.attendance_sessions to service_role;

comment on table public.attendance_sessions is '협력사별 컨설팅 출석 세션(회차)';
comment on column public.attendance_sessions.checkin_code is '빈 문자열이면 1클릭 출석, 4자리 숫자면 현장 인증코드 검증';

create table if not exists public.attendance_records (
  id text primary key,
  session_id text not null,
  company_id text not null references public.companies (id) on delete cascade,
  participant_id text not null references public.participants (id) on delete cascade,
  status text not null check (status in ('present', 'absent')),
  checked_in_at timestamptz,
  checked_by_role text not null default 'participant' check (checked_by_role in ('participant', 'admin', 'pmo')),
  checked_by_name text not null default '',
  note text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (session_id, participant_id),
  foreign key (session_id, company_id) references public.attendance_sessions (id, company_id) on delete cascade
);

create index if not exists attendance_records_company_session_idx
  on public.attendance_records (company_id, session_id);

create index if not exists attendance_records_participant_idx
  on public.attendance_records (participant_id);

drop trigger if exists attendance_records_set_updated_at on public.attendance_records;
create trigger attendance_records_set_updated_at
before update on public.attendance_records
for each row execute function public.set_updated_at();

alter table public.attendance_records enable row level security;

revoke all on table public.attendance_records from anon, authenticated;
grant all on table public.attendance_records to service_role;

comment on table public.attendance_records is '참여자별 출석 세션 출결 기록 (present/absent)';
