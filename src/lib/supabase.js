import { createClient } from "@supabase/supabase-js";

// Browser Supabase client. The anon key is meant to be public — Row-Level
// Security (see the SQL for the `profiles` table) is what actually protects
// each user's data. The service_role key must NEVER appear in front-end code.
// Sign-in links (email confirmation, password reset, Google) that land on the old Render
// address — Supabase's fallback when a return address isn't on its allow-list — are forwarded
// to the main site with the login details intact, before this client reads them.
if (typeof window !== "undefined" && window.location.hostname === "f-minus.onrender.com" && /access_token=|[?&]code=|error_description=|type=(signup|recovery|magiclink)/.test(window.location.hash + window.location.search)) {
  window.location.replace("https://www.fminus.study/" + window.location.search + window.location.hash);
}

export const supabase = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL,
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
);

// After a sign-in link logs you in, Supabase wipes the login details from the address by
// setting an empty hash, which leaves a bare "#" at the end (www.fminus.study/#). Drop it.
if (typeof window !== "undefined") {
  const dropBareHash = () => {
    if (window.location.href.endsWith("#")) window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
  };
  supabase.auth.onAuthStateChange(() => setTimeout(dropBareHash, 0));
  window.addEventListener("hashchange", dropBareHash);
}
