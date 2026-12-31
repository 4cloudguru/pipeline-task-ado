import { warning } from 'azure-pipelines-task-lib/task.js'
import { randomUUID } from 'node:crypto'
import { existsSync, renameSync, unlinkSync } from 'node:fs'
import { EnvironmentVariableHelper } from '../environment-variables/environment-variables.js'
import { writeSecretFile } from './secure-temp.js'

/**
 * An Azure DevOps ID token is valid for a few minutes. This is short enough that
 * the file still holds a valid one after a renewal has failed once.
 */
export const SECRET_RENEWAL_INTERVAL_MS = 2 * 60_000

/**
 * Writes a sign-in token to a file, and replaces it with a new one until the file
 * is deleted.
 *
 * A cloud SDK exchanges the token for a session, and reads the file again when
 * that session ends. By then the first token has long expired, so a command that
 * outlasts the session loses its credentials unless the file has a newer one.
 *
 * `request` is a callback, rather than the ID of a service connection, so that the
 * call that sends a credential out stays in the consumer's own source, where the
 * consumer's gates look for it. It can also exchange the ID token for another one.
 *
 * There is nothing to stop: delete the file, as the cleanup of the step does anyway.
 */
export async function writeRenewedSecretFile(
  filePath: string,
  request: () => Promise<string>,
): Promise<void> {
  writeMasked(filePath, await request())

  const renew = async (): Promise<void> => {
    try {
      if (existsSync(filePath)) {
        const secret = await request()
        // The step can end during the request: a file written now would stay behind.
        if (existsSync(filePath)) replaceFile(filePath, secret)
      }
    } catch (error) {
      if (existsSync(filePath)) {
        warning(
          `Could not renew the sign-in token of the service connection; trying again in ` +
            `${SECRET_RENEWAL_INTERVAL_MS / 60_000} minutes. ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
    if (!existsSync(filePath)) clearInterval(timer)
  }
  const timer = setInterval(() => void renew(), SECRET_RENEWAL_INTERVAL_MS)
  // The task must be able to end while the timer is set.
  timer.unref()
}

function writeMasked(filePath: string, secret: string): void {
  EnvironmentVariableHelper.registerSecret(secret)
  writeSecretFile(filePath, secret)
}

/** Renames a complete file into place, so that a reader never sees a part of a token. */
function replaceFile(filePath: string, secret: string): void {
  const next = `${filePath}.${randomUUID()}`
  writeMasked(next, secret)
  try {
    renameSync(next, filePath)
  } catch (error) {
    unlinkSync(next)
    throw error
  }
}
