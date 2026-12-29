// Never inherit the developer's payment provider for isolated integration tests.
process.env.NODE_ENV = 'test';
process.env.PAYMENT_GATEWAY = 'mock';
