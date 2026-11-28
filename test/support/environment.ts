export const testEnvironment = {
  ownerDatabaseUrl:
    process.env['TEST_OWNER_DATABASE_URL'] ??
    'postgres://wagering:wagering@localhost:5432/wagering',
  appDatabaseUrl:
    process.env['TEST_APP_DATABASE_URL'] ??
    'postgres://wagering_app:wagering_app@localhost:5432/wagering',
  sqsEndpoint: process.env['SQS_ENDPOINT'] ?? 'http://localhost:4567',
  sqsRegion: process.env['SQS_REGION'] ?? 'us-east-1',
};

process.env['AWS_ACCESS_KEY_ID'] ??= 'test';
process.env['AWS_SECRET_ACCESS_KEY'] ??= 'test';
