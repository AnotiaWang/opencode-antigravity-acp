import fs from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"

export interface TempDirRegistry {
  readonly make: (prefix?: string) => string
  readonly cleanup: () => void
}

export function createTempDirRegistry(defaultPrefix = "acp-test-"): TempDirRegistry {
  const dirs: string[] = []
  return {
    make(prefix = defaultPrefix): string {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
      dirs.push(dir)
      return dir
    },
    cleanup(): void {
      while (dirs.length > 0) {
        const dir = dirs.pop()!
        try {
          fs.rmSync(dir, { recursive: true, force: true })
        } catch {}
      }
    },
  }
}

export function makeTempDir(prefix = "acp-test-", track?: string[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  track?.push(dir)
  return dir
}

export function writeJson(filePath: string, data: unknown, pretty = false): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, pretty ? JSON.stringify(data, null, 2) : JSON.stringify(data), "utf8")
}

export function startTestServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ readonly url: string; readonly close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler)
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address()
      if (!addr || typeof addr === "string") {
        reject(new Error("failed to bind test server"))
        return
      }
      resolve({
        url: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise<void>((resClose) => {
            try {
              ;(server as any).closeAllConnections?.()
            } catch {}
            server.close(() => resClose())
          }),
      })
    })
  })
}
