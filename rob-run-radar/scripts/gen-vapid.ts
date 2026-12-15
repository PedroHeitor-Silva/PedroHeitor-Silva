import { generateVapidKeys } from "../src/worker/push/webpush";

const k = await generateVapidKeys();
console.log("Guarde estas chaves (a privada é SECRETA):\n");
console.log(`VAPID_PUBLIC_KEY=${k.publicKey}`);
console.log(`VAPID_PRIVATE_KEY=${k.privateKey}`);
console.log("\nPara produção:\n  npx wrangler secret put VAPID_PUBLIC_KEY\n  npx wrangler secret put VAPID_PRIVATE_KEY");
