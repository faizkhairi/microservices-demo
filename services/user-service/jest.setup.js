// Runs before every spec file. The services refuse to start without a JWT
// secret of at least 32 characters, so give the tests one.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'jest-only-secret-0123456789-abcdefghij';
// Service tokens use their own secret; keep it different so a mix-up fails a test.
process.env.SERVICE_JWT_SECRET = process.env.SERVICE_JWT_SECRET || 'jest-only-service-secret-9876543210-zyxwvutsrq';
