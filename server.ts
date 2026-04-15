#!/usr/bin/env bun
// Local Typst playground. Live SVG preview + file management.
import { resolve, relative, dirname, extname, basename, join } from "node:path";
import { mkdir, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync, readdirSync, readFileSync } from "node:fs";

const PORT = 8765;
const HERE = import.meta.dir;
const INDEX = Bun.file(join(HERE, "index.html"));
const ROOT = resolve(Bun.argv[2] ?? process.cwd());
const IGNORE_DIRS = new Set([".git", "node_modules", ".venv", "__pycache__", "target"]);
const ASSET_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", ".pdf", ".bib", ".yaml", ".yml", ".json", ".csv", ".toml"]);

function safePath(rel: string): string {
  const p = resolve(ROOT, rel);
  if (p !== ROOT && !p.startsWith(ROOT + "/")) throw new Error("outside root");
  return p;
}

async function listFiles(): Promise<{ typ: string[]; assets: string[] }> {
  const typ: string[] = [], assets: string[] = [];
  async function walk(dir: string) {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      if (e.name.startsWith(".") || IGNORE_DIRS.has(e.name)) continue;
      const full = join(dir, e.name);
      if (e.isDirectory()) await walk(full);
      else if (e.isFile()) {
        const rel = relative(ROOT, full);
        const ext = extname(e.name).toLowerCase();
        if (ext === ".typ") typ.push(rel);
        else if (ASSET_EXTS.has(ext)) assets.push(rel);
      }
    }
  }
  await walk(ROOT);
  typ.sort(); assets.sort();
  return { typ, assets };
}

const MIME: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".svg": "image/svg+xml", ".webp": "image/webp", ".pdf": "application/pdf",
  ".json": "application/json", ".yaml": "text/yaml", ".yml": "text/yaml",
  ".csv": "text/csv", ".toml": "text/plain", ".bib": "text/plain",
};

function json(obj: unknown, status = 200): Response {
  return new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json" } });
}

async function compile(req: Request, fmt: "svg" | "pdf"): Promise<Response> {
  let path: string, source: string, target: string;
  try {
    const data = await req.json() as { path: string; source: string };
    path = data.path; source = data.source;
    target = safePath(path);
  } catch (e) {
    return json({ ok: false, error: String(e) }, 400);
  }

  await mkdir(dirname(target), { recursive: true });
  await Bun.write(target, source);

  if (fmt === "pdf") {
    const proc = Bun.spawn(["typst", "compile", "--root", ROOT, "--format", "pdf", target, "-"], {
      stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).arrayBuffer(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (code !== 0) return json({ ok: false, error: stderr });
    return new Response(stdout, {
      headers: {
        "Content-Type": "application/pdf",
        "Content-Disposition": `attachment; filename="${basename(target, extname(target))}.pdf"`,
      },
    });
  }

  const td = mkdtempSync(join(tmpdir(), "typst-"));
  try {
    const tmpl = join(td, "page-{0p}.svg");
    const proc = Bun.spawn(["typst", "compile", "--root", ROOT, "--format", "svg", target, tmpl], {
      stdout: "pipe", stderr: "pipe",
    });
    const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    if (code !== 0) return json({ ok: false, error: stderr });
    const pages = readdirSync(td)
      .filter(n => n.startsWith("page-") && n.endsWith(".svg"))
      .sort()
      .map(n => readFileSync(join(td, n), "utf-8"));
    return json({ ok: true, pages });
  } finally {
    rmSync(td, { recursive: true, force: true });
  }
}

Bun.serve({
  port: PORT,
  hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url);
    const { pathname, searchParams } = url;

    if (req.method === "GET") {
      if (pathname === "/" || pathname === "/index.html") {
        return new Response(INDEX, { headers: { "Content-Type": "text/html; charset=utf-8" } });
      }
      if (pathname === "/files") {
        const { typ, assets } = await listFiles();
        return json({ root: ROOT, files: typ, assets });
      }
      if (pathname === "/file") {
        try {
          const p = safePath(searchParams.get("path") ?? "");
          const source = await Bun.file(p).text();
          return json({ ok: true, source });
        } catch (e) {
          return json({ ok: false, error: String(e) }, 400);
        }
      }
      if (pathname === "/asset") {
        try {
          const p = safePath(searchParams.get("path") ?? "");
          const f = Bun.file(p);
          if (!(await f.exists())) return new Response("Not Found", { status: 404 });
          const ctype = MIME[extname(p).toLowerCase()] ?? f.type ?? "application/octet-stream";
          return new Response(f, { headers: { "Content-Type": ctype } });
        } catch {
          return new Response("Not Found", { status: 404 });
        }
      }
      return new Response("Not Found", { status: 404 });
    }

    if (req.method === "POST") {
      if (pathname === "/compile") return compile(req, "svg");
      if (pathname === "/pdf") return compile(req, "pdf");
      if (pathname === "/upload") {
        try {
          const form = await req.formData();
          const destRel = form.get("path") as string;
          const file = form.get("data") as File;
          const target = safePath(destRel);
          await mkdir(dirname(target), { recursive: true });
          await Bun.write(target, file);
          return json({ ok: true, path: destRel });
        } catch (e) {
          return json({ ok: false, error: String(e) }, 400);
        }
      }
      if (pathname === "/new") {
        try {
          const data = await req.json() as { path: string; source?: string };
          const p = safePath(data.path);
          if (await Bun.file(p).exists()) return json({ ok: false, error: "file exists" }, 400);
          await mkdir(dirname(p), { recursive: true });
          await Bun.write(p, data.source ?? "");
          return json({ ok: true });
        } catch (e) {
          return json({ ok: false, error: String(e) }, 400);
        }
      }
      if (pathname === "/save") {
        try {
          const data = await req.json() as { path: string; source: string };
          const p = safePath(data.path);
          await mkdir(dirname(p), { recursive: true });
          await Bun.write(p, data.source);
          return json({ ok: true });
        } catch (e) {
          return json({ ok: false, error: String(e) }, 400);
        }
      }
      return new Response("Not Found", { status: 404 });
    }

    return new Response("Method Not Allowed", { status: 405 });
  },
});

console.log(`Typst playground on http://127.0.0.1:${PORT}  (root: ${ROOT})`);
