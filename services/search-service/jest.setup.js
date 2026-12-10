// Runs before every spec file. The service refuses to start without a JWT
// secret of at least 32 characters, so give the tests one. It is assigned
// unconditionally so a JWT_SECRET exported in the developer's shell cannot
// change what the specs sign with.
process.env.JWT_SECRET = 'jest-only-secret-0123456789-abcdefghij';
