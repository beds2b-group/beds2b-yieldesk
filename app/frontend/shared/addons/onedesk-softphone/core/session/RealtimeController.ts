// Copyright (C) 2026 Beds2B. Generado por zammad:sync desde beds2b-softphone: no editar aquí.
// Licencia MIT (LICENSE de beds2b-softphone). Se incluye en esta versión modificada de Zammad, distribuida bajo AGPL-3.0. Ver MODIFICATIONS.md.

import { asSoftphoneError } from '../ports/SoftphoneError.ts'
import { retryDelayMs } from '../registration/retryPolicy.ts'

import type { EngineState } from './EngineState.ts'
import type { RealtimeStatus } from './snapshot.ts'
import type { BackendApi } from '../ports/BackendApi.ts'
import type { CancelTask, Clock } from '../ports/Clock.ts'
import type { Unsubscribe } from '../ports/events.ts'
import type { Logger } from '../ports/Logger.ts'
import type { AgentStatusChange, RealtimeChannel } from '../ports/RealtimeChannel.ts'
import type { SoftphoneErrorCode } from '../ports/SoftphoneError.ts'

export interface RealtimeControllerDependencies {
  state: EngineState
  realtime: RealtimeChannel
  backend: BackendApi
  clock: Clock
  logger: Logger
  // Cada vez que el canal conecta (también tras una caída): lo que pasó mientras tanto no llega por
  // el hub y hay que volver a leerlo (por ejemplo, la vista de supervisión).
  onConnected?: () => void
}

// Canal en tiempo real de la pestaña líder (ENDPOINTS_MVP.md §18): se abre con la sesión, se
// mantiene abierto mientras dure y aplica al teléfono los cambios de estado que hace One-Desk por su
// cuenta (Offline → Paused al conectar, WrapUp al colgar, Offline por desconexión…).
//
// Sin este canal One-Desk da el teléfono por cerrado a los 30 s y no le ofrece llamadas, así que no
// se rinde nunca: reintenta con espera creciente, como el registro.
export class RealtimeController {
  private readonly deps: RealtimeControllerDependencies
  private readonly subscriptions: Unsubscribe[]
  private cancelScheduled: CancelTask | null = null
  // Como en la sesión y el registro: lo que llega de un ciclo anterior (antes de Salir o de dejar de
  // ser líder) se descarta.
  private cycle = 0
  private running = false
  // One-Desk cerró el canal (sesión caducada, rol cambiado…): al volver hay que releer el perfil,
  // porque la sesión nueva puede traer otro rol.
  private dropped = false

  constructor(deps: RealtimeControllerDependencies) {
    this.deps = deps
    this.subscriptions = [
      deps.realtime.on('agentStatusChanged', (change) => this.handleStatusChange(change)),
      deps.realtime.on('closed', (error) => this.handleClosed(error?.code ?? null)),
      deps.realtime.on('reconnecting', () => {
        if (this.running) this.setStatus('lost')
      }),
      deps.realtime.on('reconnected', () => {
        if (!this.running) return
        this.setStatus('connected')
        this.colleaguesChanged()
        this.deps.onConnected?.()
      }),
    ]
  }

  start(): void {
    if (this.running) return
    this.running = true
    this.cycle += 1
    void this.attempt(this.cycle, 1, false)
  }

  // Salir o dejar de ser líder. Al cerrar la conexión, One-Desk empieza a contar la desconexión.
  async stop(): Promise<void> {
    this.cancelPending()
    this.cycle += 1
    if (!this.running) return
    this.running = false
    this.setStatus('idle')
    try {
      await this.deps.realtime.disconnect()
    } catch (error) {
      this.deps.logger.warn('Realtime disconnect failed', { code: asSoftphoneError(error).code })
    }
  }

  async dispose(): Promise<void> {
    for (const unsubscribe of this.subscriptions.splice(0)) unsubscribe()
    await this.stop()
  }

  // `renewSession`: el intento anterior falló porque One-Desk ya no reconocía la sesión. Se abre
  // otra con la cookie de Zammad antes de volver a conectar, como hace OneDeskBackend con REST.
  private async attempt(cycle: number, attempt: number, renewSession: boolean): Promise<void> {
    try {
      if (renewSession) await this.deps.backend.startSession()
      if (cycle !== this.cycle) return
      await this.deps.realtime.connect()
      if (cycle !== this.cycle) {
        // Se pulsó Salir mientras conectaba: la conexión que acaba de abrirse sobra.
        if (!this.running) await this.deps.realtime.disconnect()
        return
      }
      if (this.dropped) {
        await this.refreshAgent()
        if (cycle !== this.cycle) return
        this.dropped = false
      }
      this.deps.logger.info('Realtime channel connected', { attempt })
      this.setStatus('connected')
      this.colleaguesChanged()
      this.deps.onConnected?.()
    } catch (error) {
      if (cycle === this.cycle) this.retry(asSoftphoneError(error, 'network').code, cycle, attempt)
    }
  }

  private handleClosed(code: SoftphoneErrorCode | null): void {
    if (!this.running) return
    this.dropped = true
    this.cycle += 1
    this.retry(code ?? 'network', this.cycle, 0)
  }

  private retry(code: SoftphoneErrorCode, cycle: number, failedAttempt: number): void {
    this.deps.logger.warn('Realtime channel unavailable', { code, attempt: failedAttempt })
    this.setStatus('lost')
    this.cancelPending()
    // Tras una caída se reconecta enseguida; tras un intento fallido, con espera creciente.
    const delay = failedAttempt === 0 ? 0 : retryDelayMs(failedAttempt)
    this.cancelScheduled = this.deps.clock.schedule(delay, () => {
      this.cancelScheduled = null
      void this.attempt(cycle, failedAttempt + 1, code === 'unauthenticated')
    })
  }

  // One-Desk avisa de los cambios de todos los agentes. Cualquiera puede cambiar la lista de
  // compañeros; el estado del teléfono solo cambia con el del propio agente. Un aviso más antiguo
  // que el estado que ya se tiene (por ejemplo, la respuesta del endpoint 10 llegó antes) se
  // descarta.
  private handleStatusChange({ agentId, presence }: AgentStatusChange): void {
    const { session, presence: current } = this.deps.state.snapshot
    if (session.status !== 'active') return
    this.colleaguesChanged()
    if (session.agent.id !== agentId) return
    const currentSince = current?.since ?? null
    if (currentSince !== null && presence.since !== null && presence.since < currentSince) return
    this.deps.state.patch({ presence })
  }

  // Solo es un aviso: la lista se vuelve a pedir entera al endpoint 11, que tiene la regla de quién
  // es transferible (DECISIONES.md, transferencia #2).
  private colleaguesChanged(): void {
    this.deps.state.patch({ colleaguesRevision: this.deps.state.snapshot.colleaguesRevision + 1 })
  }

  // Antes de onConnected, para que la supervisión se cargue (o no) con el rol nuevo. Si falla, el
  // canal sigue conectado con el perfil que había: no es motivo para volver a desconectar.
  private async refreshAgent(): Promise<void> {
    try {
      const { profile, pauseReasons } = await this.deps.backend.getMe()
      if (this.deps.state.snapshot.session.status !== 'active') return
      this.deps.state.patch({ session: { status: 'active', agent: profile }, pauseReasons })
    } catch (error) {
      this.deps.logger.warn('Agent profile refresh failed', {
        code: asSoftphoneError(error, 'backend').code,
      })
    }
  }

  private setStatus(realtime: RealtimeStatus): void {
    if (this.deps.state.snapshot.realtime !== realtime) this.deps.state.patch({ realtime })
  }

  private cancelPending(): void {
    this.cancelScheduled?.()
    this.cancelScheduled = null
  }
}
