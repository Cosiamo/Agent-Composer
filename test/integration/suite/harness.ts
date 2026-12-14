export interface IntegrationTest {
  name: string;
  fn: () => Promise<void>;
}

export const tests: IntegrationTest[] = [];

export function test(name: string, fn: () => Promise<void>): void {
  tests.push({ name, fn });
}
