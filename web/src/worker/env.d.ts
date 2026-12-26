// 任意の Worker の Secret。wrangler.jsonc の secrets.required に入れないので、wrangler types は書かない。
// 意味は src/worker/registry/credentials.ts と agentRelease.ts、設定は docs/deploy.md。
interface Env {
	DOCKERHUB_USERNAME?: string;
	DOCKERHUB_TOKEN?: string;
	GH_RELEASES_TOKEN?: string;
}
