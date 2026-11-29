// Loads `.env.local` for the live suite with Node's built-in loader (no dotenv dependency).
// Values are never printed; a missing file fails the run with a clear message.
try {
  process.loadEnvFile('.env.local');
} catch {
  throw new Error('Live tests need .env.local with the service credentials');
}
