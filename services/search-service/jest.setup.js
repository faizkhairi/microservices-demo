// Runs before every spec file. The service refuses to start without a JWT
// secret of at least 32 characters, so give the tests one.
process.env.JWT_SECRET = process.env.JWT_SECRET || 'jest-only-secret-0123456789-abcdefghij';
