// Child process for the lock-contention test: one getAccessToken call, token on stdout.
import { getAccessToken } from "../../../src/auth.ts";

const [url, tokenFile] = process.argv.slice(2);
if (url === undefined || tokenFile === undefined) {
  process.stderr.write("usage: worker.ts <url> <token-file>\n");
  process.exit(2);
}
try {
  const token = await getAccessToken({ name: "fake", url, tokenFile });
  process.stdout.write(token);
} catch (error) {
  process.stderr.write(`${(error as Error).message}\n`);
  process.exit(1);
}
