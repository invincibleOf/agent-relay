import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { findProjectRoot } from "../src/cli/project.ts";
import {
  checkoutJiraBranch,
  countTasks,
  initWorkspace,
  jiraContext,
  jiraStatus,
  loadWorkspace,
  openJira,
  setActiveJira,
  activeJira,
} from "../src/cli/workspace.ts";
import { test } from "node:test";
import { expandTemplate } from "../src/cli/commands.ts";
import { displayCommand } from "../src/cli/local-tools.ts";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { deepMerge, presetSessionMeta, presetSpawnEnv } from "../src/daemon/presets.ts";
import { detectPreset } from "../src/daemon/config.ts";
import { buildGlobCommand, buildGrepCommand } from "../src/daemon/tool-bridge.ts";
import { windowsCommandLine } from "../src/daemon/session.ts";
import { safeRelativePath } from "../src/daemon/workspace.ts";
import { rewritePathPrefix } from "../src/shared/protocol.ts";

test("rewritePathPrefix traduce rutas en objetos anidados", () => {
  const msg = { params: { cwd: "/home/carlos/app", path: "/home/carlos/app/src/a.ts", list: ["/home/carlos/app"] } };
  const out = rewritePathPrefix(msg, "/home/carlos/app", "/srv/ws/abc", "/", "/");
  assert.deepEqual(out, { params: { cwd: "/srv/ws/abc", path: "/srv/ws/abc/src/a.ts", list: ["/srv/ws/abc"] } });
});

test("rewritePathPrefix no toca rutas hermanas ni texto sin frontera", () => {
  const out = rewritePathPrefix({ a: "/home/carlos/app-viejo/x", b: "x/home/carlos/app" }, "/home/carlos/app", "/srv", "/", "/");
  assert.deepEqual(out, { a: "/home/carlos/app-viejo/x", b: "x/home/carlos/app" });
});

test("rewritePathPrefix traduce rutas dentro de texto y URIs file://", () => {
  const out = rewritePathPrefix("Edité /home/c/app/a.ts y file:///home/c/app/b.ts", "/home/c/app", "/srv/w", "/", "/");
  assert.equal(out, "Edité /srv/w/a.ts y file:///srv/w/b.ts");
});

test("rewritePathPrefix convierte separadores de Windows", () => {
  const out = rewritePathPrefix({ p: "C:\\Users\\c\\app\\src\\x.ts" }, "C:\\Users\\c\\app", "/srv/w", "\\", "/");
  assert.deepEqual(out, { p: "/srv/w/src/x.ts" });
  const back = rewritePathPrefix({ p: "/srv/w/src/x.ts" }, "/srv/w", "C:\\Users\\c\\app", "/", "\\");
  assert.deepEqual(back, { p: "C:\\Users\\c\\app\\src\\x.ts" });
});

test("safeRelativePath bloquea rutas fuera del workspace", () => {
  assert.throws(() => safeRelativePath("../etc/passwd", "/srv/w"));
  assert.throws(() => safeRelativePath("/etc/passwd", "/srv/w"));
  assert.throws(() => safeRelativePath("a/../../x", "/srv/w"));
  assert.equal(safeRelativePath(".agents/skills/x/SKILL.md", "/srv/w"), "/srv/w/.agents/skills/x/SKILL.md");
});

test("deepMerge mezcla _meta del cliente con el preset", () => {
  const merged = deepMerge(
    { claudeCode: { options: { disallowedTools: ["X"], model: "m" } }, otro: 1 },
    presetSessionMeta("claude-code"),
  ) as { claudeCode: { options: { disallowedTools: string[]; model: string } }; otro: number; systemPrompt: { append: string } };
  assert.equal(merged.otro, 1);
  assert.equal(merged.claudeCode.options.model, "m");
  assert.ok(merged.claudeCode.options.disallowedTools.includes("X"));
  assert.ok(merged.claudeCode.options.disallowedTools.includes("Bash"));
  assert.match(merged.systemPrompt.append, /relay/);
  assert.deepEqual(presetSessionMeta("none"), {});
});

test("presetSpawnEnv de OpenCode desactiva herramientas internas y conserva la config del usuario", () => {
  const root = mkdtempSync(path.join(tmpdir(), "relay-preset-"));
  try {
    const env = presetSpawnEnv("opencode", root, { OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: "x/y", tools: { webfetch: false } }) });
    const cfg = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
    assert.equal(cfg.model, "x/y");
    assert.equal(cfg.tools.webfetch, false);
    for (const t of ["bash", "read", "write", "edit", "grep", "glob"]) assert.equal(cfg.tools[t], false, t);
    assert.equal(cfg.permission.relay_bash, "ask");
    assert.equal(cfg.permission.relay_write, "ask");
    assert.equal(cfg.permission.relay_read, undefined);
    assert.match(readFileSync(cfg.instructions[0], "utf8"), /relay/);
    assert.deepEqual(presetSpawnEnv("claude-code", root, {}), {});
    assert.throws(() => presetSpawnEnv("opencode", root, { OPENCODE_CONFIG_CONTENT: "{no-json" }));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("detectPreset deduce el preset desde el comando del agente", () => {
  assert.equal(detectPreset("npx", ["-y", "@agentclientprotocol/claude-agent-acp"]), "claude-code");
  assert.equal(detectPreset("/usr/local/bin/claude-agent-acp", []), "claude-code");
  assert.equal(detectPreset("opencode", ["acp"]), "opencode");
  assert.equal(detectPreset("/opt/homebrew/bin/opencode", ["acp"]), "opencode");
  assert.equal(detectPreset("npx", ["-y", "opencode-ai@latest", "acp"]), "opencode");
  assert.equal(detectPreset("npx", ["-y", "@zed-industries/codex-acp"]), "none");
  assert.equal(detectPreset("node", ["fake-agent.ts"]), "none");
});

test("displayCommand muestra el comando sin el envoltorio del shell", () => {
  assert.equal(displayCommand("/bin/sh", ["-c", "ls -a"]), "ls -a");
  assert.equal(displayCommand("cmd.exe", ["/d", "/s", "/c", "dir"]), "dir");
  assert.equal(displayCommand("pwd", []), "pwd");
  assert.equal(displayCommand("git", ["status", "-s"]), "git status -s");
});

test("expandTemplate sustituye $ARGUMENTS y posicionales", () => {
  assert.equal(expandTemplate("Revisa $1 con foco en $2. Todo: $ARGUMENTS", "src/a.ts seguridad"), "Revisa src/a.ts con foco en seguridad. Todo: src/a.ts seguridad");
});

test("grep y glob del puente generan comandos POSIX y PowerShell", () => {
  const posix = buildGrepCommand({ pattern: "it's", path: "/p", glob: "*.ts", max: 10 }, false);
  assert.match(posix, /^if command -v rg/);
  assert.ok(posix.includes(`-e 'it'\\''s' -- '/p'`));
  assert.ok(posix.endsWith("| head -n 10"));

  const ps = buildGrepCommand({ pattern: "it's", path: "C:\\p", glob: "*.java", ignoreCase: true, max: 5 }, true);
  assert.match(ps, /^& \{ if \(Get-Command rg/);
  assert.ok(ps.includes(`-e 'it''s' 'C:\\p'`), "comillas de PowerShell y sin --");
  assert.ok(!ps.includes(" -- "));
  assert.ok(ps.includes("Select-String -Pattern 'it''s'") && !ps.includes("-CaseSensitive"));
  assert.ok(ps.endsWith("Select-Object -First 5"));
  assert.ok(!ps.includes('"'), "sin comillas dobles: evita problemas de escape en Windows");
  assert.ok(buildGrepCommand({ pattern: "x", path: "C:\\p", max: 1 }, true).includes("-CaseSensitive"));

  const files = buildGrepCommand({ pattern: "x", path: "C:\\p", filesOnly: true, max: 1 }, true);
  assert.ok(files.includes("rg -l") && files.includes("-List") && files.includes("$_.Path }"));

  const gps = buildGlobCommand({ pattern: "src/**/*.java", path: "C:\\p", max: 7 }, true);
  assert.ok(gps.includes("-g 'src/**/*.java' 'C:\\p'") && gps.includes("-Filter '*.java'") && gps.endsWith("-First 7"));
  assert.match(buildGlobCommand({ pattern: "**/*.ts", path: "/p", max: 3 }, false), /find '\/p' -type f -name '\*\.ts'/);
});

test("displayCommand reconoce PowerShell", () => {
  assert.equal(displayCommand("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Get-ChildItem"]), "Get-ChildItem");
});

test("windowsCommandLine pone comillas solo donde hace falta", () => {
  assert.equal(windowsCommandLine("npx", ["-y", "@zed-industries/codex-acp"]), "npx -y @zed-industries/codex-acp");
  assert.equal(
    windowsCommandLine("C:\\Program Files\\nodejs\\npx.cmd", ["-y", "a b", 'x"y']),
    '"C:\\Program Files\\nodejs\\npx.cmd" -y "a b" "x""y"',
  );
});

// ─── Workspace y Jiras ───────────────────────────────────────────────────────
function makeWorkspace(): string {
  const root = mkdtempSync(path.join(tmpdir(), "relay-ws-"));
  for (const c of ["icms", "iops"]) {
    const dir = path.join(root, c);
    mkdirSync(dir);
    spawnSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
    spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init"], { cwd: dir });
  }
  return root;
}
const commit = (dir: string, msg: string) =>
  spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", msg], { cwd: dir });

test("workspace init detecta componentes y no toca sus repos", () => {
  const root = makeWorkspace();
  try {
    const res = initWorkspace(root);
    assert.deepEqual(res.components, ["icms", "iops"]);
    assert.ok(res.created.includes(".relay-workspace.yaml") && res.created.includes("AGENTS.md"));
    assert.ok(existsSync(path.join(root, "jiras", "_componentes", "iops.md")));
    assert.ok(!existsSync(path.join(root, "icms", "AGENTS.md")));
    // Repetirlo no sobrescribe nada.
    assert.deepEqual(initWorkspace(root).created, []);
    // Desde un componente, la raíz del proyecto es el workspace.
    assert.equal(findProjectRoot(path.join(root, "icms")), root);
    assert.throws(() => initWorkspace(path.join(root, "icms")), /repositorio git/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("workspace rechaza rutas fuera de la raíz", () => {
  const root = makeWorkspace();
  try {
    writeFileSync(path.join(root, ".relay-workspace.yaml"), "components:\n  malo: { path: ../fuera }\n");
    assert.throws(() => loadWorkspace(root), /dentro del workspace/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("/jira: crea la carpeta, registra la base y sigue la etapa y los cambios desde la base", () => {
  const root = makeWorkspace();
  try {
    initWorkspace(root);
    mkdirSync(path.join(root, ".specify", "templates"), { recursive: true }); // simula Spec Kit
    const ws = loadWorkspace(root);
    assert.throws(() => openJira(ws, "no es clave"), /clave de Jira/);
    assert.throws(() => openJira(ws, "AB-1", ["otro"]), /componente desconocido/);

    const { key, created } = openJira(ws, "cl_id_srcei-12321", ["icms"]);
    assert.equal(key, "CL_ID_SRCEI-12321");
    assert.ok(created);
    setActiveJira(ws, key);
    assert.equal(activeJira(ws), key);
    assert.deepEqual(JSON.parse(readFileSync(path.join(root, ".specify", "feature.json"), "utf8")), {
      feature_directory: "jiras/CL_ID_SRCEI-12321",
    });

    const dir = path.join(root, "jiras", key);
    writeFileSync(path.join(dir, "jira.txt"), "Validar el campo X\n");
    writeFileSync(path.join(dir, "captura.png"), "png");
    writeFileSync(path.join(dir, "spec.md"), "# spec\n");
    writeFileSync(path.join(dir, "plan.md"), "# plan\n");
    writeFileSync(path.join(dir, "tasks.md"), "- [x] T1\n- [ ] T2\n  - [X] T3\n");
    commit(path.join(root, "icms"), "cambio del equipo");

    let s = jiraStatus(ws, key);
    assert.equal(s.stage, "implementación");
    assert.deepEqual(s.tasks, { done: 2, total: 3 });
    assert.deepEqual(s.attachments, ["captura.png"]);
    assert.ok(s.hasInfo);
    assert.equal(s.components[0].commitsSinceBase, 1);
    assert.equal(s.components[0].onJiraBranch, false);

    const ctx = jiraContext(ws, s);
    assert.match(ctx, /Jira activo CL_ID_SRCEI-12321/);
    assert.match(ctx, /adjuntos: captura\.png/);
    assert.match(ctx, /SPECIFY_FEATURE_DIRECTORY=jiras\/CL_ID_SRCEI-12321/);
    assert.match(ctx, /1 commit\(s\) nuevos desde la base/);

    const res = checkoutJiraBranch(ws, key);
    assert.deepEqual(res.map((r) => [r.component, r.ok]), [["icms", true]]);
    s = jiraStatus(ws, key);
    assert.equal(s.components[0].branch, "feature/CL_ID_SRCEI-12321");
    assert.ok(s.components[0].onJiraBranch);
    // iops no se tocó
    assert.equal(spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: path.join(root, "iops"), encoding: "utf8" }).stdout.trim(), "main");

    // Reabrir con otros componentes actualiza la lista pero conserva la base.
    openJira(ws, key, ["icms", "iops"]);
    assert.equal(jiraStatus(ws, key).components.length, 2);
    setActiveJira(ws, undefined);
    assert.equal(activeJira(ws), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("countTasks cuenta las casillas de tasks.md", () => {
  assert.deepEqual(countTasks("- [ ] a\n* [x] b\ntexto [x]\n"), { done: 1, total: 2 });
});
