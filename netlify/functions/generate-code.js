// Admin-only. Creates one sequential access code in the form S27-0001
// (S for Siddiqi, 2-digit year, sequential 4-digit number in signup order
// for that year) and stores the patient's first/last name and surgery date
// in Supabase. Patient names are stored on the backend only — they are
// never sent to, or stored in, the patient-facing app. The patient app
// only sends the code itself to validate-code.
// Protected by ADMIN_SECRET — a password-like value set in Netlify's
// environment variables and shared only with office staff who manage codes.
const { createClient } = require('@supabase/supabase-js');

function normalizeName(value) {
  return String(value || '').trim().replace(/\s+/g, ' ');
}

function isValidName(value) {
  // Letters (including accented), spaces, hyphens, apostrophes. 2-60 chars.
  return /^[\p{L}'\u2019\-\s]{2,60}$/u.test(value);
}

function isValidDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(value + 'T12:00:00Z');
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

function yearPrefix(surgeryDate) {
  if (surgeryDate && isValidDate(surgeryDate)) {
    return String(Number(surgeryDate.slice(0, 4)) % 100).padStart(2, '0');
  }
  return String(new Date().getFullYear() % 100).padStart(2, '0');
}

function formatCode(prefix, n) {
  return 'S' + prefix + '-' + String(n).padStart(4, '0');
}

async function nextNumber(supabase, prefix) {
  // Preferred: atomic counter in Postgres (see supabase-schema.sql /
  // supabase-migration-s27-names.sql). The counter table is keyed by the
  // full prefix, e.g. "S27", so each year has its own 0001 sequence.
  const { data, error } = await supabase.rpc('next_code_number', {
    p_prefix: 'S' + prefix,
  });
  if (!error && Number.isInteger(data)) return data;

  // Fallback if the counter function has not been created yet: scan the
  // highest existing number for this prefix and use the next one. The
  // insert retry loop below handles the rare collision under concurrency.
  const { data: rows, error: scanError } = await supabase
    .from('access_codes')
    .select('code')
    .like('code', 'S' + prefix + '-%')
    .limit(10000);
  if (scanError) throw scanError;
  let max = 0;
  for (const row of rows || []) {
    const m = /^S\d{2}-(\d{4})$/.exec(row.code || '');
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max + 1;
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') {
    return { statusCode: 405, body: 'Method not allowed' };
  }

  const adminKey = event.headers['x-admin-key'];
  if (!adminKey || adminKey !== process.env.ADMIN_SECRET) {
    return { statusCode: 401, body: JSON.stringify({ error: 'Not authorized' }) };
  }

  let body = {};
  try {
    body = JSON.parse(event.body || '{}');
  } catch (e) {
    return { statusCode: 400, body: JSON.stringify({ error: 'Bad request' }) };
  }

  const firstName = normalizeName(body.firstName ?? body.first_name);
  const lastName = normalizeName(body.lastName ?? body.last_name);
  const surgeryDate = String(body.surgeryDate ?? body.surgery_date ?? '').trim();

  if (!isValidName(firstName) || !isValidName(lastName)) {
    return {
      statusCode: 400,
      body: JSON.stringify({ error: 'Enter a valid first and last name.' }),
    };
  }
  if (surgeryDate && !isValidDate(surgeryDate)) {
    return {
      statusCode: 400,
      body: JSON.stringify({ error: 'Surgery date must be a valid date.' }),
    };
  }

  const supabase = createClient(
    process.env.SUPABASE_URL,
    process.env.SUPABASE_SERVICE_ROLE_KEY
  );

  // Same patient + surgery date already has an active code? Return it
  // instead of creating a duplicate. A revoked code is not reused.
  let lookup = supabase
    .from('access_codes')
    .select('code, status, first_name, last_name, surgery_date, created_at')
    .ilike('first_name', firstName)
    .ilike('last_name', lastName)
    .eq('status', 'active');
  lookup = surgeryDate
    ? lookup.eq('surgery_date', surgeryDate)
    : lookup.is('surgery_date', null);
  const { data: existing, error: lookupError } = await lookup.maybeSingle();

  if (lookupError) {
    // Most likely cause: the name/surgery-date columns do not exist yet
    // because the Supabase migration has not been run.
    return {
      statusCode: 500,
      body: JSON.stringify({
        error:
          'Database setup incomplete. Run supabase-migration-s27-names.sql in Supabase, then try again.',
      }),
    };
  }
  if (existing) {
    return {
      statusCode: 200,
      body: JSON.stringify({
        code: existing.code,
        created_at: existing.created_at,
        first_name: existing.first_name,
        last_name: existing.last_name,
        surgery_date: existing.surgery_date,
        reused: true,
      }),
    };
  }

  const prefix = yearPrefix(surgeryDate || null);

  // Retry on the extremely unlikely unique-constraint collision (e.g. a
  // code created outside this function, or a fallback counter race).
  for (let attempt = 0; attempt < 10; attempt++) {
    let n;
    try {
      n = await nextNumber(supabase, prefix);
    } catch (e) {
      return { statusCode: 500, body: JSON.stringify({ error: 'Server error' }) };
    }
    if (n > 9999) {
      return {
        statusCode: 500,
        body: JSON.stringify({ error: 'No numbers left for S' + prefix }),
      };
    }
    const code = formatCode(prefix, n);
    const { data, error } = await supabase
      .from('access_codes')
      .insert({
        code,
        first_name: firstName,
        last_name: lastName,
        surgery_date: surgeryDate || null,
        status: 'active',
      })
      .select('code, created_at, first_name, last_name, surgery_date')
      .single();

    if (!error) {
      return {
        statusCode: 200,
        body: JSON.stringify({
          code: data.code,
          created_at: data.created_at,
          first_name: data.first_name,
          last_name: data.last_name,
          surgery_date: data.surgery_date,
          reused: false,
        }),
      };
    }
    if (error.code !== '23505') {
      // Not a unique-constraint collision — a real error.
      return { statusCode: 500, body: JSON.stringify({ error: 'Server error' }) };
    }
    // Collision: loop and take the next number.
  }
  return {
    statusCode: 500,
    body: JSON.stringify({ error: 'Could not generate a unique code, try again' }),
  };
};
