import { createInterface } from "node:readline";
import { hashAdminPassword } from "./auth.ts";
import { createStoreFromEnv } from "./index.ts";

async function promptPassword(label: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((resolve) => {
    rl.question(label, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  const store = createStoreFromEnv();
  await store.init();
  try {
    if (cmd === "migrate") {
      console.log(JSON.stringify({ ok: true, action: "migrate" }));
      return;
    }

    if (cmd === "init-admin") {
      const emailIdx = rest.indexOf("--email");
      const email =
        (emailIdx >= 0 ? rest[emailIdx + 1] : undefined) ??
        process.env.ADMIN_INITIAL_EMAIL ??
        "";
      if (!email) {
        throw new Error("必须指定管理员邮箱：node ./src/cli.ts init-admin --email <email>");
      }
      const password =
        process.env.ADMIN_INITIAL_PASSWORD?.trim() ||
        (await promptPassword(`请输入管理员 ${email} 的初始密码（至少 10 位）：`));
      const hash = hashAdminPassword(password);
      const admin = await store.upsertAdmin(email, hash);
      console.log(
        JSON.stringify({
          ok: true,
          action: "init-admin",
          admin_id: admin.admin_id,
          email: admin.email,
        }),
      );
      return;
    }

    console.error("用法: node ./src/cli.ts <migrate | init-admin --email <email>>");
    process.exit(1);
  } finally {
    await store.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
