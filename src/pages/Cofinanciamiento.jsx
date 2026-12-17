import React, { useEffect, useRef, useState } from 'react'
import { ArrowUpDown, DollarSign, RefreshCw } from 'lucide-react'
import { listarApicultoresPadron, editarApicultorPadron, suscribirPadron } from '../lib/apicultoresPadron'
import { normalizarRutApicultor } from '../lib/apicultoresSyncPolicy'

const COLUMNAS = [
  ['nombre', 'Nombre'], ['rut', 'RUT'], ['comuna', 'Comuna'], ['cofinanciamiento', 'Cofinanciamiento'],
]
const ESTADOS = { pagado: 'Pagado', no_pagado: 'No pagado' }

export function ordenarCofinanciamiento(filas, campo, direccion) {
  const valor = fila => campo === 'nombre'
    ? (fila.nombre_completo || `${fila.nombres || ''} ${fila.apellidos || ''}`).trim()
    : campo === 'cofinanciamiento' ? (ESTADOS[fila.cofinanciamiento] || '')
      : campo === 'rut' ? (fila.rut || '').replace(/[.\-]/g, '') : fila[campo] || ''
  return [...filas].sort((a, b) => direccion * String(valor(a)).localeCompare(String(valor(b)), 'es', { numeric: true, sensitivity: 'base' }))
}

export function filtrarCofinanciamiento(filas, busqueda) {
  const normalizar = valor => String(valor || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim()
  const texto = normalizar(busqueda)
  const rut = texto.replace(/[.\-\s]/g, '')
  return filas.filter(fila => [fila.nombre_completo, `${fila.nombres || ''} ${fila.apellidos || ''}`, fila.comuna]
    .some(valor => normalizar(valor).includes(texto))
    || (rut !== '' && normalizar(fila.rut).replace(/[.\-\s]/g, '').includes(rut)))
}

export default function Cofinanciamiento() {
  const [filas, setFilas] = useState([])
  const [busqueda, setBusqueda] = useState('')
  const [orden, setOrden] = useState({ campo: 'nombre', direccion: 1 })
  const [abierto, setAbierto] = useState(null)
  const [cargando, setCargando] = useState(true)
  const [guardando, setGuardando] = useState(null)
  const [error, setError] = useState('')
  const [listo, setListo] = useState(false)
  const [mensaje, setMensaje] = useState('')
  const ocupado = useRef(false)

  async function cargar() {
    if (ocupado.current) return
    ocupado.current = true
    setCargando(true)
    setError('')
    setAbierto(null)
    try {
      const filasCargadas = await listarApicultoresPadron('uuid,nombre_completo,nombres,apellidos,rut,comuna,cofinanciamiento,cofinanciamiento_efectivo,updated_at')
      setFilas(filasCargadas)
      setListo(true)
    } catch (e) {
      setError(`No se pudo cargar el listado: ${e.message}`)
      setListo(false)
    } finally {
      ocupado.current = false
      setCargando(false)
    }
  }

  useEffect(() => {
    cargar()
    return suscribirPadron(cargar)
  }, [])

  async function cambiar(fila, estado) {
    if (ocupado.current || !listo || !ESTADOS[estado]) return
    setAbierto(null)
    if (fila.cofinanciamiento === estado) return
    ocupado.current = true
    if (ESTADOS[fila.cofinanciamiento] && !window.confirm(
      `¿Confirmas cambiar el cofinanciamiento de ${fila.nombre_completo || fila.rut || 'este apicultor'} de ${ESTADOS[fila.cofinanciamiento]} a ${ESTADOS[estado]}?`
    )) {
      ocupado.current = false
      return
    }
    setGuardando(fila.uuid)
    setAbierto(null)
    setError('')
    setMensaje('')
    try {
      const data = await editarApicultorPadron(fila.uuid, { cofinanciamiento: estado }, fila.updated_at)
      setFilas(prev => prev.map(f => f.uuid === data.uuid ? { ...f, cofinanciamiento: estado, updated_at: data.updated_at } : f))
      setMensaje('Estado guardado correctamente.')
    } catch (e) {
      setError(`No se guardó el cambio. Se conserva el estado anterior: ${e.message}`)
    } finally {
      ocupado.current = false
      setGuardando(null)
    }
  }

  function ordenar(campo) {
    setAbierto(null)
    setOrden(prev => ({ campo, direccion: prev.campo === campo ? -prev.direccion : 1 }))
  }

  const filtradas = filtrarCofinanciamiento(filas, busqueda)
  const porRut = new Map()
  for (const fila of filas) {
    const rut = normalizarRutApicultor(fila.rut)
    if (rut) porRut.set(rut, (porRut.get(rut) || 0) + 1)
  }
  const rutsRepetidos = [...porRut.values()].filter(cantidad => cantidad > 1).length

  return (
    <div className="p-4 space-y-4">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-lg font-bold flex items-center gap-2"><DollarSign className="w-5 h-5 text-emerald-700" />Cofinanciamiento</h2>
        <button type="button" onClick={cargar} disabled={cargando || !!guardando}
          className="flex items-center gap-2 text-sm rounded-lg border px-3 py-2 disabled:opacity-50">
          <RefreshCw className={`w-4 h-4 ${cargando ? 'animate-spin' : ''}`} />Actualizar
        </button>
      </div>
      <div className="max-w-sm">
        <label htmlFor="buscar-cofinanciamiento" className="block text-xs font-medium text-gray-600 mb-1">Buscar apicultor</label>
        <input id="buscar-cofinanciamiento" type="search" value={busqueda}
          onChange={e => { setBusqueda(e.target.value); setAbierto(null) }}
          placeholder="Nombre, RUT o comuna…" className="input-field w-full" />
      </div>
      {rutsRepetidos > 0 && <div role="alert" className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
        El servidor contiene {filas.length} fichas y {porRut.size} RUT distintos; {rutsRepetidos} RUT tienen fichas repetidas.
        No se han borrado ni fusionado registros. Las filas repetidas están identificadas para revisión antes de cambiar sus pagos.
      </div>}
      <p className="text-sm text-gray-500">{filtradas.length} de {filas.length} fichas. Presiona $ para la primera selección o el estado para cambiarlo. Blanco: sin selección; verde: pagado; rojo: no pagado.</p>
      {error && <div role="alert" className="rounded-lg bg-red-50 border border-red-200 p-3 text-sm text-red-700">{error}</div>}
      <p role="status" className="text-sm text-emerald-700">{guardando ? 'Guardando…' : mensaje}</p>
      {cargando && <p className="text-sm text-gray-500">Cargando listado…</p>}
      <div className="overflow-x-auto rounded-lg border border-gray-200">
        <table className="w-full text-sm border-collapse">
          <thead className="bg-gray-50">
            <tr>{COLUMNAS.map(([campo, titulo]) => (
              <th key={campo} scope="col" aria-sort={orden.campo === campo ? (orden.direccion === 1 ? 'ascending' : 'descending') : 'none'} className="text-left px-3 py-3 border-b">
                <button type="button" onClick={() => ordenar(campo)} className="flex items-center gap-2">
                  {titulo}<ArrowUpDown className="w-3 h-3" />{orden.campo === campo ? (orden.direccion === 1 ? ' ↑' : ' ↓') : ''}
                </button>
              </th>
            ))}</tr>
          </thead>
          <tbody>
            {ordenarCofinanciamiento(filtradas, orden.campo, orden.direccion).map(fila => (
              <tr key={fila.uuid} className={`border-b last:border-0 ${fila.cofinanciamiento === 'pagado' ? 'bg-green-50' : fila.cofinanciamiento === 'no_pagado' ? 'bg-red-50' : 'bg-white'}`}>
                <td className="px-3 py-3">{fila.nombre_completo || `${fila.nombres || ''} ${fila.apellidos || ''}`.trim()}</td>
                <td className="px-3 py-3 whitespace-nowrap">{fila.rut || '—'}
                  {(porRut.get(normalizarRutApicultor(fila.rut)) || 0) > 1 && <span className="block text-xs text-amber-800">RUT repetido: revisar fichas</span>}
                </td>
                <td className="px-3 py-3">{fila.comuna || '—'}</td>
                <td className="px-3 py-3">
                  <button type="button" disabled={!listo || cargando || !!guardando}
                    aria-label={`Cambiar cofinanciamiento de ${fila.nombre_completo || fila.rut || 'apicultor'}`}
                    aria-expanded={abierto === fila.uuid}
                    onClick={() => setAbierto(prev => prev === fila.uuid ? null : fila.uuid)}
                    className="inline-flex items-center gap-2 rounded-lg border border-gray-300 bg-white px-3 py-2 disabled:opacity-50">
                    {ESTADOS[fila.cofinanciamiento] || <><DollarSign className="w-4 h-4" /><span className="sr-only">Sin selección</span></>}
                  </button>
                  {abierto === fila.uuid && (
                    <div className="mt-2 flex flex-wrap gap-2" onKeyDown={e => { if (e.key === 'Escape') setAbierto(null) }}>
                      {Object.entries(ESTADOS).map(([valor, texto]) => (
                        <button key={valor} type="button" onClick={() => cambiar(fila, valor)}
                          className="rounded-lg border border-gray-300 bg-white px-3 py-2 hover:bg-gray-100">{texto}</button>
                      ))}
                    </div>
                  )}
                </td>
              </tr>
            ))}
            {!cargando && listo && filtradas.length === 0 && <tr><td colSpan={4} className="p-4 text-center text-gray-500">{filas.length ? 'No hay resultados para esta búsqueda.' : 'No hay apicultores activos.'}</td></tr>}
          </tbody>
        </table>
      </div>
    </div>
  )
}
