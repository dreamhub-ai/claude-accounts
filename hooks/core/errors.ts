// Errors for the core modules. Error codes for the core modules (no exit numbers: nothing exits).
//
// signals.py is not ported. No signal reaches a hooks module. Its jobs moved: (a) the switch
// deadline is a Deadline check in ops; (b) "shield" (do not cut an undo short) is automatic,
// because nothing interrupts an async function between awaits except a thrown error.
import type { ErrorCode } from './types'

export class HelperError extends Error {
  code: ErrorCode
  step: string | null

  constructor(code: ErrorCode, message: string, step?: string) {
    super(message)
    this.name = 'HelperError'
    this.code = code
    this.step = step ?? null
  }
}

export function fail(code: ErrorCode, message: string, step?: string): never {
  throw new HelperError(code, message, step)
}

export function isHelperError(e: unknown): e is HelperError {
  return e instanceof HelperError
}

// Test fault "crash_after_<step>": the process "dies" here, so every undo is skipped.
export class SimulatedCrash extends Error {
  step: string

  constructor(step: string) {
    super('simulated crash after ' + step)
    this.name = 'SimulatedCrash'
    this.step = step
  }
}
