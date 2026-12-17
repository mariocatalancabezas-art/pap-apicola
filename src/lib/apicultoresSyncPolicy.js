export const normalizarRutApicultor = valor => String(valor || '').replace(/[^0-9kK]/g, '').toUpperCase()

export function nombreApicultor(fila) {
  return String(fila.nombre_completo || `${fila.nombres || ''} ${fila.apellidos || ''}`)
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().trim().replace(/\s+/g, ' ')
}

export function conflictoIdentidadApicultor(fila, otros) {
  const rut = normalizarRutApicultor(fila.rut)
  const nombre = nombreApicultor(fila)
  return otros.find(otro => otro.uuid !== fila.uuid && (
    (rut && rut === normalizarRutApicultor(otro.rut))
    || (nombre && nombre === nombreApicultor(otro))
  ))
}

export function planificarEnvioApicultor(local, remotos) {
  const remoto = remotos.find(fila => fila.uuid === local.uuid)
  if (remoto) {
    const cambiaIdentidad = normalizarRutApicultor(local.rut) !== normalizarRutApicultor(remoto.rut)
      || nombreApicultor(local) !== nombreApicultor(remoto)
    if (cambiaIdentidad && conflictoIdentidadApicultor(local, remotos)) {
      throw new Error('El cambio de RUT o nombre coincide con otra ficha; se conserva pendiente de revisión sin sobrescribirla.')
    }
    if (remoto.deleted_at && !local.deleted_at) throw new Error('El registro está eliminado en el servidor. La copia local se conserva para revisión; no se reactivará automáticamente.')
    if (new Date(remoto.updated_at || 0).getTime() > new Date(local.updated_at || 0).getTime()) {
      throw new Error('Hay una versión más reciente en el servidor. Los cambios locales se conservan para revisión y no sobrescribirán esa versión.')
    }
    return 'actualizar'
  }
  if (conflictoIdentidadApicultor(local, remotos)) {
    throw new Error('Ya existe una ficha con el mismo RUT o nombre y otro identificador. La copia local se conserva; no se creará ni fusionará automáticamente.')
  }
  if (local.creado_manual !== true) {
    throw new Error('Ficha local sin registro en el servidor ni creación manual confirmada. Se conserva pendiente para revisión, sin insertarla automáticamente.')
  }
  return 'crear'
}
