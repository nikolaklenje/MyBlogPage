// Loads env files for the live suite with Node's built-in loader (no dotenv dependency), in
// Next.js precedence order: `.env.local` first, then `.env` (an already-set variable is not
// overwritten). Values are never printed; a missing `.env.local` fails the run clearly.
try {
  process.loadEnvFile('.env.local');
} catch {
  throw new Error('Live tests need .env.local with the service credentials');
}
try {
  process.loadEnvFile('.env'); // public Supabase URL/anon key live here
} catch {
  // optional
}
