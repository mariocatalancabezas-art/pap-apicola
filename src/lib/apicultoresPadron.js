import { supabase } from './supabase'
import { db } from './db'

const COLUMNAS_PADRON = 'uuid,nombres,apellidos,nombre_completo,rut,telefono,email,n_reg_sag,comuna,direccion,programa_indap,observaciones,observaciones_tecnica,created_at,updated_at,cofinanciamiento,cofinanciamiento_efectivo,fichas_historicas'

const CAMPOS_EDITABLES = new Set([
  'nombres', 'apellidos', 'nombre_completo', 'rut', 'telefono', 'email', 'n_reg_sag',
  'comuna', 'direccion', 'programa_indap', 'password', 'usuario_sipec', 'contraseña_sipec',
  'contraseña_sii', 'observaciones', 'observaciones_tecnica', 'cofinanciamiento',
])

function comprobarConexion() {
  if (!supabase) throw new Error('Supabase no está configurado')
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    throw new Error('El padrón requiere conexión. No se enviarán ni crearán fichas desde copias locales.')
  }
}

function comprobarError(error) {
  if (!error) return
  if (['42P01', 'PGRST205', '42703', 'PGRST204'].includes(error.code)) {
    throw new Error('Falta habilitar el padrón maestro en Supabase. No se utilizará una lista local alternativa.')
  }
  if (error.code === 'PGRST116') throw new Error('La ficha cambió en otro dispositivo o ya no está activa. Actualiza el listado antes de guardar.')
  throw new Error(error.message)
}

export function filaDelPadron(fila) {
  return { ...fila, id: fila.uuid, cofinanciamiento: fila.cofinanciamiento_efectivo ?? fila.cofinanciamiento }
}

export async function listarApicultoresPadron(columnas = COLUMNAS_PADRON) {
  comprobarConexion()
  const porUuid = new Map()
  let cursor = null
  for (;;) {
    let query = supabase.from('apicultores_padron').select(columnas).order('uuid').limit(500)
    if (cursor) query = query.gt('uuid', cursor)
    const { data, error } = await query
    comprobarError(error)
    for (const fila of data || []) porUuid.set(fila.uuid, filaDelPadron(fila))
    if (!data || data.length < 500) break
    const siguiente = data[data.length - 1].uuid
    if (!siguiente || siguiente === cursor) throw new Error('La paginación del padrón no avanzó; no se mostrará un listado parcial.')
    cursor = siguiente
  }
  return [...porUuid.values()].sort((a, b) => String(a.nombre_completo || '').localeCompare(String(b.nombre_completo || ''), 'es'))
}

export async function obtenerApicultorPadron(id) {
  comprobarConexion()
  let uuid = String(id)
  if (/^\d+$/.test(uuid)) uuid = (await db.apicultores.get(Number(id)))?.uuid
  if (!uuid) return null
  const { data, error } = await supabase.from('apicultores_padron').select(COLUMNAS_PADRON).eq('uuid', uuid).maybeSingle()
  comprobarError(error)
  if (data) return filaDelPadron(data)
  const { data: historica, error: errorHistorico } = await supabase.from('apicultores')
    .select('duplicado_de').eq('uuid', uuid).maybeSingle()
  comprobarError(errorHistorico)
  if (historica?.duplicado_de && historica.duplicado_de !== uuid) return obtenerApicultorPadron(historica.duplicado_de)
  return null
}

export async function historicoApicultorPadron(uuid, camposObservaciones = []) {
  comprobarConexion()
  const columnas = ['uuid', 'nombre_completo', 'rut', 'telefono', 'email', 'comuna', 'direccion', 'programa_indap', 'cofinanciamiento', 'created_at', 'updated_at',
    ...camposObservaciones.filter(campo => ['observaciones', 'observaciones_tecnica'].includes(campo))]
  const { data, error } = await supabase.from('apicultores').select(columnas.join(','))
    .eq('duplicado_de', uuid).order('created_at')
  comprobarError(error)
  return data || []
}

export function camposEditablesPadron(datos) {
  return Object.fromEntries(Object.entries(datos).filter(([clave]) => CAMPOS_EDITABLES.has(clave)))
}

export async function crearApicultorPadron(datos) {
  comprobarConexion()
  const { data, error } = await supabase.from('apicultores').insert({
    ...camposEditablesPadron(datos), alta_confirmada: true,
  }).select('uuid').single()
  comprobarError(error)
  notificarCambioPadron()
  return data
}

export async function editarApicultorPadron(id, cambios, version) {
  comprobarConexion()
  const actual = await obtenerApicultorPadron(id)
  if (!actual) throw new Error('La ficha ya no pertenece al padrón activo')
  const token = version || actual.updated_at
  let query = supabase.from('apicultores').update({ ...camposEditablesPadron(cambios), updated_at: new Date().toISOString(), edicion_confirmada: true })
    .eq('uuid', actual.uuid).is('duplicado_de', null).is('deleted_at', null)
  query = token ? query.eq('updated_at', token) : query.is('updated_at', null)
  const { data, error } = await query.select('uuid,updated_at').single()
  comprobarError(error)
  notificarCambioPadron()
  return data
}

export async function eliminarApicultorPadron(id, version) {
  comprobarConexion()
  const actual = await obtenerApicultorPadron(id)
  if (!actual) throw new Error('La ficha ya no pertenece al padrón activo')
  const ahora = new Date().toISOString()
  let query = supabase.from('apicultores').update({ deleted_at: ahora, updated_at: ahora, baja_confirmada: true })
    .eq('uuid', actual.uuid).is('duplicado_de', null).is('deleted_at', null)
  const token = version || actual.updated_at
  query = token ? query.eq('updated_at', token) : query.is('updated_at', null)
  const { error } = await query.select('uuid').single()
  comprobarError(error)
  notificarCambioPadron()
}

function notificarCambioPadron() {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('pap:padron-cambio'))
}

export function suscribirPadron(callback) {
  const refrescar = () => {
    if (!document.hidden && navigator.onLine) callback()
  }
  window.addEventListener('focus', refrescar)
  window.addEventListener('online', refrescar)
  window.addEventListener('pap:padron-cambio', refrescar)
  const intervalo = window.setInterval(refrescar, 30000)
  const canal = supabase?.channel(`padron-${Math.random().toString(36).slice(2)}`)
    .on('postgres_changes', { event: '*', schema: 'public', table: 'apicultores' }, refrescar).subscribe()
  return () => {
    window.removeEventListener('focus', refrescar)
    window.removeEventListener('online', refrescar)
    window.removeEventListener('pap:padron-cambio', refrescar)
    window.clearInterval(intervalo)
    if (canal) supabase.removeChannel(canal)
  }
}
