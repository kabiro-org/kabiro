CREATE TABLE team_resource (
  id uuid PRIMARY KEY,
  title text NOT NULL,
  url text NOT NULL,
  description text NOT NULL DEFAULT '',
  category text NOT NULL,
  pinned boolean NOT NULL DEFAULT false,
  created_by uuid REFERENCES "user"(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX team_resource_category_index ON team_resource(category);
--> statement-breakpoint
INSERT INTO team_resource (id, title, url, description, category, pinned)
VALUES
  (
    '01994a7d-1000-7000-8000-000000000001',
    'Engineering Handbook',
    'https://docs.example.com/handbook',
    'Architecture decisions, coding standards, and onboarding guides.',
    'docs',
    true
  ),
  (
    '01994a7d-1000-7000-8000-000000000002',
    'Staging Environment',
    'https://staging.example.com',
    'Pre-production deployment for QA sign-off and release verification.',
    'environments',
    true
  ),
  (
    '01994a7d-1000-7000-8000-000000000003',
    'Observability & Dashboards',
    'https://metrics.example.com',
    'Service latency, error budgets, and OTLP trace explorer.',
    'tools',
    false
  ),
  (
    '01994a7d-1000-7000-8000-000000000004',
    'On-Call Rotation & Escalation',
    'https://oncall.example.com',
    'Current primary responders, incident runbooks, and handover notes.',
    'team',
    false
  )
ON CONFLICT (id) DO NOTHING;
