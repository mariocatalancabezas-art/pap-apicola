import React, { useEffect, useState } from 'react'
import { Link, useParams } from 'react-router-dom'
import { useAuth } from '../lib/AuthContext'
import { obtenerApicultorPadron, historicoApicultorPadron } from '../lib/apicultoresPadron'

const CAMPOS = [
  ['rut', 'RUT'], ['telefono', 'Teléfono'], ['email', 'Correo'], ['comuna', 'Comuna'],
  ['direccion', 'Dirección'], ['programa_indap', 'Programa'], ['cofinanciamiento', 'Cofinanciamiento'],
]

export default function HistoricoApicultor() {
  const { uuid } = useParams()
  const { user } = useAuth()
  const esAdmin = user?.rol === 'admin'
  const [principal, setPrincipal] = useState(null)
  const [historico, setHistorico] = useState([])
  const [error, setError] = useState('')
  const [cargando, setCargando] = useState(true)

  useEffect(() => {
    let vigente = true
    setCargando(true)
    Promise.all([
      obtenerApicultorPadron(uuid),
      historicoApicultorPadron(uuid, esAdmin ? ['observaciones', 'observaciones_tecnica'] : []),
    ]).then(([actual, anteriores]) => {
      if (vigente) { setPrincipal(actual); setHistorico(anteriores) }
    }).catch(e => { if (vigente) setError(e.message) })
      .finally(() => { if (vigente) setCargando(false) })
    return () => { vigente = false }
  }, [uuid, esAdmin])

  return (
    <div className="p-4 space-y-4">
      <Link to="/apicultores" className="text-sm text-honey-700 underline">Volver a Apicultores</Link>
      <h2 className="text-lg font-bold">Histórico conservado de {principal?.nombre_completo || 'apicultor'}</h2>
      <p className="text-sm text-gray-600">Estas fichas son antecedentes de una misma persona, no apicultores adicionales. Se conservan sin borrarlas ni sobrescribir sus datos. Esta pantalla es de solo lectura.</p>
      {error && <p role="alert" className="text-red-700">{error}</p>}
      {cargando && <p role="status">Cargando…</p>}
      {!cargando && [principal, ...historico].filter(Boolean).map((fila, indice) => (
        <section key={fila.uuid} className="rounded-lg border bg-white p-4 space-y-2">
          <h3 className="font-semibold">{indice === 0 && principal ? 'Ficha principal del padrón' : 'Ficha histórica conservada'} — {fila.nombre_completo}</h3>
          <dl className="grid gap-2 sm:grid-cols-2 text-sm">
            {CAMPOS.map(([campo, etiqueta]) => <div key={campo}>
              <dt className="text-gray-500">{etiqueta}</dt>
              <dd className="whitespace-pre-wrap">{campo === 'cofinanciamiento'
                ? ({ pagado: 'Pagado', no_pagado: 'No pagado' }[fila[campo]] || 'Sin selección')
                : fila[campo] || '—'}</dd>
            </div>)}
          </dl>
          {esAdmin && ['observaciones', 'observaciones_tecnica'].map(campo => fila[campo] && <details key={campo}>
            <summary className="cursor-pointer text-sm font-medium">{campo === 'observaciones' ? 'Observaciones administrativas originales' : 'Observaciones técnicas originales'}</summary>
            <pre className="mt-2 whitespace-pre-wrap break-words text-xs rounded bg-gray-50 p-3">{typeof fila[campo] === 'string' ? fila[campo] : JSON.stringify(fila[campo], null, 2)}</pre>
          </details>)}
          <p className="text-xs text-gray-400">Identificador: {fila.uuid}</p>
        </section>
      ))}
    </div>
  )
}
