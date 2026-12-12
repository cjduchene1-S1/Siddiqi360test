// Admin-only. Returns every code and its status for the admin table view.
// Patient names and surgery dates are returned here for staff use only;
// they are never sent to the patient-facing app.
const { createClient } = require('@supabase/supabase-js');

exports.handler = async (event) => {
  const adminKey = event.headers['x-admin-key'];
  if (!adminKey || adminKey !== process.env.ADMIN_SECRET) {
    return { statusCode: 401, body: JSON.stringify({ error: 'Not authorized' }) };
  }

  const supabase = createClient(
    process.env.SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY
  );

  const columns =
    'code, status, first_name, last_name, surgery_date, note, created_at, redemption_count, last_used_at';
  let { data, error } = await supabase
    .from('access_codes')
    .select(columns)
    .order('created_at', { ascending: false });

  if (error) {
    // Graceful fallback for a database that has not had the name columns
    // added yet: show the legacy codes without names rather than failing
    // the whole admin page. Generating new codes still requires the
    // migration (see generate-code.js).
    const legacy = await supabase
      .from('access_codes')
      .select('code, status, note, created_at, redemption_count, last_used_at')
      .order('created_at', { ascending: false });
    if (legacy.error) {
      return { statusCode: 500, body: JSON.stringify({ error: 'Server error' }) };
    }
    data = (legacy.data || []).map((row) => ({
      ...row,
      first_name: null,
      last_name: null,
      surgery_date: null,
    }));
    error = null;
  }

  return { statusCode: 200, body: JSON.stringify({ codes: data }) };
};
