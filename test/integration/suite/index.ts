import { tests } from './harness';

export async function run(): Promise<void> {
  require('./workflows.test');
  let failed = 0;
  for (const t of tests) {
    const started = Date.now();
    try {
      await t.fn();
      console.log(`ok - ${t.name} (${Date.now() - started} ms)`);
    } catch (err) {
      failed++;
      console.error(`not ok - ${t.name}\n`, err);
    }
  }
  console.log(`# ${tests.length - failed}/${tests.length} integration tests passed`);
  if (failed) throw new Error(`${failed} integration test(s) failed`);
}
