import { createClient } from "@supabase/supabase-js";

// Browser Supabase client. The anon key is meant to be public — Row-Level
// Security (see the SQL for the `profiles` table) is what actually protects
// each user's data. The service_role key must NEVER appear in front-end code.
export const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
);
