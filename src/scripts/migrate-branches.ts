import { connectDB, disconnectDB } from '../config/db';
import { migrateBranches } from '../modules/branches/migration';
async function main() {
  const apply = process.argv.includes('--apply');
  if (process.argv.includes('--dry-run') && apply) throw Error('Choose a single mode');
  await connectDB(undefined, apply);
  const result = await migrateBranches(apply);
  console.log(result);
  if (result.invalid) process.exitCode = 1;
}
main()
  .catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  })
  .finally(disconnectDB);
