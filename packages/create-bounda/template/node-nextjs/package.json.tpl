{
  "name": "{{name}}",
  "private": true,
  "type": "module",
  "engines": {
    "node": ">=22.18"
  },
  "scripts": {
    "prepare": "bounda generate --app-dir . && next typegen",
    "generate": "bounda generate --app-dir . && next typegen",
    "dev": "next dev",
    "build": "next build",
    "start": "next start",
    "typecheck": "next typegen && tsc --noEmit -p tsconfig.json",
    "test": "vitest run"
  },
  "dependencies": {
    "@bounda-dev/core": "{{boundaVersion}}",
    "@bounda-dev/nextjs": "{{boundaVersion}}",
    "{{adapterPackage}}": "{{boundaVersion}}",
    "next": "{{nextVersion}}",
    "react": "{{reactVersion}}",
    "react-dom": "{{reactVersion}}"
  },
  "devDependencies": {
    "@bounda-dev/cli": "{{boundaVersion}}",
    "@types/node": "{{typesNodeVersion}}",
    "@types/react": "{{typesReactVersion}}",
    "@types/react-dom": "{{typesReactDomVersion}}",
    "typescript": "{{typescriptVersion}}",
    "vite": "{{viteVersion}}",
    "vitest": "{{vitestVersion}}"
  }
}
