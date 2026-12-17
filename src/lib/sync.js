import { db, SYNC_STATUS } from './db'
import { supabase, isSupabaseConfigured } from './supabase'
import { nombreSeguro, VISITAS_FOTOS_BUCKET } from './visitaFotos'

let isSyncing = false
let pendingSync = false
let syncListeners = []
let fullSyncInProgress = false
let hasDoneInitialSync = false
let autoSyncSetup = false

// Margen de solape para la sincronización incremental. El cursor (last_sync_*) se
// guarda con la hora local del dispositivo; si el reloj de otro dispositivo va
// ligeramente atrasado, su registro nuevo podría tener un updated_at menor que el
// cursor y perderse. Restamos este margen al consultar para no perder cambios
// (volver a traer filas ya conocidas es inofensivo: el merge es idempotente).
const SYNC_OVERLAP_MS = 5 * 60 * 1000

function cursorConBuffer(clave) {
  const last = localStorage.getItem(clave)
  if (!last) return '1970-01-01T00:00:00Z'
  const t = new Date(last).getTime()
  if (Number.isNaN(t)) return '1970-01-01T00:00:00Z'
  return new Date(t - SYNC_OVERLAP_MS).toISOString()
}

export function onSyncChange(fn) {
  syncListeners.push(fn)
  return () => { syncListeners = syncListeners.filter(l => l !== fn) }
}

function notifySyncListeners(status) {
  syncListeners.forEach(fn => fn(status))
}

export async function syncAll(forceFull = false) {
  console.log('[Sync] syncAll llamado, forceFull=', forceFull)
  console.log('[Sync] isSupabaseConfigured:', isSupabaseConfigured())
  console.log('[Sync] navigator.onLine:', navigator.onLine)
  console.log('[Sync] isSyncing:', isSyncing)
  
  if (!isSupabaseConfigured()) {
    console.error('[Sync] ERROR: Supabase no está configurado')
    return
  }
  if (!navigator.onLine) {
    console.log('[Sync] Sin conexión, abortando')
    return
  }
  if (isSyncing) {
    console.log('[Sync] Ya hay sync en progreso, encolando')
    pendingSync = true
    return
  }
  
  do {
    const runFullSync = forceFull || pendingSync
    pendingSync = false
    isSyncing = true
    fullSyncInProgress = runFullSync
    notifySyncListeners('syncing')

    try {
      console.log('[Sync] Iniciando sincronización', fullSyncInProgress ? 'COMPLETA' : 'incremental')
      
      // 1. Primero enviar cambios locales pendientes
      console.log('[Sync] Paso 1: pushFotosVisita')
      await pushFotosVisita()
      console.log('[Sync] Paso 1: pushLocalChanges')
      await pushLocalChanges()
      
      // 2. Sincronizar apicultores
      console.log('[Sync] Paso 2: syncApicultores')
      await syncApicultores(fullSyncInProgress)

      // 3. Sincronizar equipo técnico
      console.log('[Sync] Paso 3: syncEquipoTecnico')
      await syncEquipoTecnico(fullSyncInProgress)
      
      // 4. Traer cambios remotos
      console.log('[Sync] Paso 4: pullRemoteChanges')
      await pullRemoteChanges(fullSyncInProgress)
      
      // 4. Procesar eliminaciones
      console.log('[Sync] Paso 4: syncDeletions')
      await syncDeletions()
      
      hasDoneInitialSync = true
      localStorage.setItem('last_sync_at', new Date().toISOString())
      notifySyncListeners('synced')
      console.log('[Sync] Completada exitosamente')
    } catch (err) {
      console.error('[Sync] Error:', err)
      console.error('[Sync] Stack:', err.stack)
      notifySyncListeners('error')
    } finally {
      isSyncing = false
      fullSyncInProgress = false
    }
  } while (pendingSync)
}

async function pushFotosVisita() {
  const pending = await db.visita_fotos
    .where('sync_status').equals(SYNC_STATUS.PENDING)
    .toArray()
  if (!pending.length) return
  const errors = []
  for (const foto of pending) {
    try {
      if (foto.deleted_at) {
        if (foto.path) {
          const { error: storageError } = await supabase.storage
            .from(VISITAS_FOTOS_BUCKET)
            .remove([foto.path])
          if (storageError) throw storageError
        }
        const { error } = await supabase
          .from('visita_fotos')
          .update({ deleted_at: foto.deleted_at, updated_at: new Date().toISOString() })
          .eq('uuid', foto.uuid)
        if (error) throw error
        await db.visita_fotos.update(foto.id, { sync_status: SYNC_STATUS.SYNCED })
        continue
      }
      if (!foto.blob) throw new Error('La fotografía no tiene contenido local')
      const path = `${foto.visita_uuid}/${foto.uuid}_${nombreSeguro(foto.nombre)}`
      const { error: uploadError } = await supabase.storage
        .from(VISITAS_FOTOS_BUCKET)
        .upload(path, foto.blob, {
          contentType: foto.mime_type || foto.blob.type || 'image/jpeg',
          upsert: true,
        })
      if (uploadError) throw uploadError
      const now = new Date().toISOString()
      const { error } = await supabase.from('visita_fotos').upsert({
        uuid: foto.uuid,
        visita_uuid: foto.visita_uuid,
        nombre: foto.nombre,
        path,
        mime_type: foto.mime_type,
        tamano: foto.tamano,
        created_at: foto.created_at,
        updated_at: now,
        deleted_at: null,
      }, { onConflict: 'uuid' })
      if (error) throw error
      await db.visita_fotos.update(foto.id, {
        path,
        sync_status: SYNC_STATUS.SYNCED,
        updated_at: now,
      })
    } catch (error) {
      console.error('[Sync] Error al sincronizar fotografía:', error)
      errors.push(error)
    }
  }
  if (errors.length) console.error(`[Sync] ${errors.length} fotografías no pudieron sincronizarse`)
}

// Sincronización de apicultores
async function sincronizarTumbaApicultor(item) {
  // Solo propagar al servidor si el borrado fue manual (usuario confirmó)
  if (item.eliminado_manual !== true) {
    console.log(`[Sync] Ignorando borrado automático de apicultor ${item.uuid}, marcando como synced`)
    await db.apicultores.update(item.id, { sync_status: SYNC_STATUS.SYNCED })
    return
  }
  const payload = { ...item }
  delete payload.cofinanciamiento
  delete payload.id
  delete payload.sync_status
  delete payload.eliminado_manual
  const now = new Date().toISOString()
  const { data: updatedRows, error } = await supabase
    .from('apicultores')
    .update({ deleted_at: payload.deleted_at, updated_at: now })
    .eq('uuid', payload.uuid)
    .select('uuid')

  if (error) throw error

  if (!updatedRows || updatedRows.length === 0) {
    const { error: upsertError } = await supabase
      .from('apicultores')
      .upsert({ ...payload, updated_at: now }, { onConflict: 'uuid' })
    if (upsertError) throw upsertError
  }

  if (payload.nombre_completo?.trim()) {
    const { error: duplicateError } = await supabase
      .from('apicultores')
      .update({ deleted_at: payload.deleted_at, updated_at: now })
      .eq('nombre_completo', payload.nombre_completo)
      .neq('uuid', payload.uuid)
    if (duplicateError) throw duplicateError
  }
}

async function syncApicultores(forceFull = false) {
  console.log('[Sync] Sincronizando apicultores...')
  
  // 1. Enviar apicultores locales pendientes
  const pendingApicultores = await db.apicultores
    .where('sync_status').equals(SYNC_STATUS.PENDING)
    .toArray()
  
  console.log(`[Sync] ${pendingApicultores.length} apicultores pendientes, ${pendingApicultores.filter(a => a.deleted_at).length} eliminados`)  
  
  let pushErrors = []
  for (const item of pendingApicultores) {
    const { id: localId, sync_status, ...payload } = item
    delete payload.cofinanciamiento
    
    if (payload.deleted_at) {
      try {
        await sincronizarTumbaApicultor(item)
        // Conservar el registro local marcado como eliminado para que no sea
        // reinsertado desde el servidor en el próximo pull.
        await db.apicultores.update(item.id, { sync_status: SYNC_STATUS.SYNCED })
      } catch (error) {
        console.error('[Sync] Error al eliminar apicultor en servidor:', error)
        pushErrors.push(error)
      }
      continue
    }
    
    const { error } = await supabase
      .from('apicultores')
      .upsert({ ...payload }, { onConflict: 'uuid' })
    
    if (error) {
      console.error('[Sync] Error al sincronizar apicultor:', error)
      pushErrors.push(error)
    } else {
      await db.apicultores.update(item.id, { sync_status: SYNC_STATUS.SYNCED })
    }
  }
  
  if (pushErrors.length > 0) {
    throw new Error(`${pushErrors.length} apicultores no pudieron sincronizarse`)
  }
  
  // 2. En modo full sync, eliminar locales que no existen en servidor
  if (forceFull) {
    const localApicultores = await db.apicultores.toArray()
    const { data: remoteUUIDs } = await supabase
      .from('apicultores')
      .select('uuid')
      .is('deleted_at', null)
    
    if (remoteUUIDs) {
      const remoteUUIDSet = new Set(remoteUUIDs.map(a => a.uuid))
      for (const local of localApicultores) {
        // No borrar registros locales marcados como eliminados; actúan como tumba
        // para evitar que reaparezcan si otro dispositivo los vuelve a subir.
        if (local.deleted_at) continue
        if (!remoteUUIDSet.has(local.uuid) && local.sync_status === SYNC_STATUS.SYNCED) {
          console.log(`[Sync] Eliminando apicultor local que ya no existe en servidor: ${local.uuid}`)
          await db.apicultores.delete(local.id)
        }
      }
    }
  }
  
  // 3. Traer apicultores del servidor, incluidos los marcados como eliminados
  let query = supabase.from('apicultores').select('*')
  
  if (!forceFull) {
    const lastSync = cursorConBuffer('last_sync_apicultores')
    query = query.gt('updated_at', lastSync)
  }
  
  const { data: remoteApicultores, error } = await query
  
  if (error) {
    console.error('[Sync] Error al traer apicultores:', error)
    throw error
  }
  
  if (remoteApicultores && remoteApicultores.length > 0) {
    console.log(`[Sync] Recibidos ${remoteApicultores.length} apicultores`)
    const localApicultores = await db.apicultores.toArray()
    const deletedLocal = localApicultores.filter(a => a.deleted_at && a.eliminado_manual === true)

    for (const remote of remoteApicultores) {
      const existing = await db.apicultores.where('uuid').equals(remote.uuid).first()

      if (remote.deleted_at) {
        if (existing?.sync_status === SYNC_STATUS.PENDING) continue
        if (existing) {
          await db.apicultores.update(existing.id, {
            deleted_at: remote.deleted_at,
            updated_at: remote.updated_at,
            sync_status: SYNC_STATUS.SYNCED,
          })
        } else {
          await db.apicultores.add({
            ...remote,
            id: undefined,
            sync_status: SYNC_STATUS.SYNCED,
          })
        }
      } else if (!existing) {
        const nombre = (remote.nombre_completo || '').trim().toUpperCase()
        const rut = (remote.rut || '').trim().toUpperCase()
        const tombstone = deletedLocal.find(local => (
          (nombre && (local.nombre_completo || '').trim().toUpperCase() === nombre)
          || (rut && (local.rut || '').trim().toUpperCase() === rut)
        ))

        if (tombstone) {
          try {
            await sincronizarTumbaApicultor({
              ...remote,
              deleted_at: tombstone.deleted_at,
            })
          } catch (error) {
            console.error(`[Sync] Error al autocurar apicultor remoto ${remote.uuid}:`, error)
          }
          console.log(`[Sync] Apicultor remoto ${remote.nombre_completo || remote.uuid} ignorado y marcado como eliminado (coincide con una eliminación previa)`)
          continue
        }

        await db.apicultores.add({ 
          ...remote, 
          id: undefined, // Dejar que Dexie asigne nuevo id local
          sync_status: SYNC_STATUS.SYNCED 
        })
      } else if (existing.deleted_at) {
        if (existing.eliminado_manual === true) {
          try {
            await sincronizarTumbaApicultor({
              ...remote,
              deleted_at: existing.deleted_at,
            })
          } catch (error) {
            console.error(`[Sync] Error al autocurar apicultor remoto ${remote.uuid}:`, error)
          }
          console.log(`[Sync] Ignorando apicultor remoto ${remote.uuid} porque fue eliminado localmente`)
        } else {
          // Eliminación local automática (no manual): el servidor manda, revivir el registro
          await db.apicultores.update(existing.id, {
            ...remote,
            id: existing.id,
            deleted_at: null,
            sync_status: SYNC_STATUS.SYNCED,
          })
        }
      } else if (existing.sync_status !== SYNC_STATUS.PENDING && new Date(remote.updated_at) > new Date(existing.updated_at || 0)) {
        // No sobrescribir registros locales pendientes (evita que una eliminación en curso se revierta)
        await db.apicultores.update(existing.id, { 
          ...remote, 
          id: existing.id, // Mantener id local
          sync_status: SYNC_STATUS.SYNCED 
        })
      }
    }
  }
  
  localStorage.setItem('last_sync_apicultores', new Date().toISOString())
  console.log('[Sync] Apicultores sincronizados')
}

async function syncEquipoTecnico(forceFull = false) {
  console.log('[Sync] Sincronizando equipo técnico...')

  // 1. Enviar equipo técnico local pendiente
  const pending = await db.equipo_tecnico
    .where('sync_status').equals(SYNC_STATUS.PENDING)
    .toArray()

  console.log(`[Sync] ${pending.length} miembros de equipo técnicos pendientes`)

  let pushErrors = []
  for (const item of pending) {
    const { id: localId, sync_status, ...payload } = item

    if (payload.deleted_at) {
      const { error } = await supabase
        .from('equipo_tecnico')
        .update({ deleted_at: payload.deleted_at, updated_at: new Date().toISOString() })
        .eq('uuid', payload.uuid)
      if (error) {
        console.error('[Sync] Error al eliminar miembro en servidor:', error)
        pushErrors.push(error)
      } else {
        await db.equipo_tecnico.update(item.id, { sync_status: SYNC_STATUS.SYNCED })
      }
      continue
    }

    const { error } = await supabase
      .from('equipo_tecnico')
      .upsert({ ...payload }, { onConflict: 'uuid' })

    if (error) {
      console.error('[Sync] Error al sincronizar miembro de equipo:', error)
      pushErrors.push(error)
    } else {
      await db.equipo_tecnico.update(item.id, { sync_status: SYNC_STATUS.SYNCED })
    }
  }

  if (pushErrors.length > 0) {
    throw new Error(`${pushErrors.length} miembros de equipo no pudieron sincronizarse`)
  }

  // 2. En modo full sync, eliminar locales que no existen en servidor
  if (forceFull) {
    const localItems = await db.equipo_tecnico.toArray()
    const { data: remoteUUIDs } = await supabase
      .from('equipo_tecnico')
      .select('uuid')
      .is('deleted_at', null)

    if (remoteUUIDs) {
      const remoteUUIDSet = new Set(remoteUUIDs.map(a => a.uuid))
      for (const local of localItems) {
        if (local.deleted_at) continue
        if (!remoteUUIDSet.has(local.uuid) && local.sync_status === SYNC_STATUS.SYNCED) {
          console.log(`[Sync] Eliminando miembro local que ya no existe en servidor: ${local.uuid}`)
          await db.equipo_tecnico.delete(local.id)
        }
      }
    }
  }

  // 3. Traer equipo técnico del servidor
  let query = supabase.from('equipo_tecnico').select('*').is('deleted_at', null)

  if (!forceFull) {
    const lastSync = cursorConBuffer('last_sync_equipo_tecnico')
    query = query.gt('updated_at', lastSync)
  }

  const { data: remoteItems, error } = await query

  if (error) {
    console.error('[Sync] Error al traer equipo técnico:', error)
    throw error
  }

  if (remoteItems && remoteItems.length > 0) {
    console.log(`[Sync] Recibidos ${remoteItems.length} miembros de equipo técnico`)

    for (const remote of remoteItems) {
      const existing = await db.equipo_tecnico.where('uuid').equals(remote.uuid).first()

      if (!existing) {
        await db.equipo_tecnico.add({
          ...remote,
          id: undefined,
          sync_status: SYNC_STATUS.SYNCED
        })
      } else if (existing.deleted_at) {
        if (existing.eliminado_manual === true) {
          console.log(`[Sync] Ignorando miembro remoto ${remote.uuid} porque fue eliminado localmente`)
        } else {
          await db.equipo_tecnico.update(existing.id, {
            ...remote,
            id: existing.id,
            deleted_at: null,
            sync_status: SYNC_STATUS.SYNCED
          })
        }
      } else if (existing.sync_status !== SYNC_STATUS.PENDING && new Date(remote.updated_at) > new Date(existing.updated_at || 0)) {
        await db.equipo_tecnico.update(existing.id, {
          ...remote,
          id: existing.id,
          sync_status: SYNC_STATUS.SYNCED
        })
      }
    }
  }

  localStorage.setItem('last_sync_equipo_tecnico', new Date().toISOString())
  console.log('[Sync] Equipo técnico sincronizado')
}

async function pushLocalChanges() {
  console.log('[Sync] Enviando cambios locales de visitas...')

  // Recuperación única: las respuestas ASB antes solo se guardaban localmente.
  // Marcamos como pendientes las visitas que aún tengan ASB en local para subirlas.
  if (!localStorage.getItem('asb_backfill_done')) {
    const conAsb = await db.visitas
      .filter(v =>
        v.sync_status === SYNC_STATUS.SYNCED && !v.deleted_at &&
        ((v.asb_anios_apicultura || '').trim() ||
         (v.asb_motivacion || '').trim() ||
         (v.asb_talleres_interes || '').trim()))
      .toArray()
    for (const v of conAsb) {
      await db.visitas.update(v.id, { sync_status: SYNC_STATUS.PENDING })
    }
    console.log(`[Sync] Backfill ASB: ${conAsb.length} visitas marcadas para subir`)
    localStorage.setItem('asb_backfill_done', '1')
  }

  const pendingVisitas = await db.visitas
    .where('sync_status').equals(SYNC_STATUS.PENDING)
    .toArray()
  
  console.log(`[Sync] ${pendingVisitas.length} visitas pendientes de sincronizar`)

  let errors = []
  for (const item of pendingVisitas) {
    const { id: localId, sync_status, ...payload } = item
    console.log(`[Sync] Enviando visita UUID: ${payload.uuid}, Nombre: ${payload.f1_nombre}`)
    
    // Si está marcado para eliminación
    if (payload.deleted_at) {
      console.log(`[Sync] Marcando como eliminada: ${payload.uuid}`)
      const { error } = await supabase
        .from('visitas')
        .update({ deleted_at: payload.deleted_at, updated_at: new Date().toISOString() })
        .eq('uuid', payload.uuid)
      if (error) {
        console.error('[Sync] Error al eliminar en servidor:', error)
        errors.push(error)
      } else {
        await db.visitas.delete(item.id)
      }
      continue
    }
    
    const { data, error } = await supabase
      .from('visitas')
      .upsert({ ...payload }, { onConflict: 'uuid' })
      .select()

    if (error) {
      console.error('[Sync] Error al sincronizar visita:', error)
      console.error('[Sync] Error detalles:', error.message, error.code)
      errors.push(error)
    } else {
      console.log(`[Sync] Visita sincronizada exitosamente: ${payload.uuid}`)
      await db.visitas.update(item.id, { sync_status: SYNC_STATUS.SYNCED })
    }
  }

  if (errors.length > 0) {
    throw new Error(`${errors.length} visitas no pudieron sincronizarse`)
  }
}

async function pullRemoteChanges(forceFull = false) {
  console.log('[Sync] Trayendo cambios remotos de visitas...')
  
  // Si es full sync, primero limpiar locales que no están en servidor
  if (forceFull) {
    console.log('[Sync] Modo FULL SYNC - limpiando datos locales antiguos')
    // Obtener todos los UUIDs locales
    const localVisitas = await db.visitas.toArray()
    const { data: remoteUUIDs } = await supabase
      .from('visitas')
      .select('uuid')
      .is('deleted_at', null)
    
    if (remoteUUIDs) {
      const remoteUUIDSet = new Set(remoteUUIDs.map(v => v.uuid))
      // Eliminar locales que no existen en servidor (fueron eliminados en otro dispositivo)
      for (const local of localVisitas) {
        if (!remoteUUIDSet.has(local.uuid) && local.sync_status === SYNC_STATUS.SYNCED) {
          console.log(`[Sync] Eliminando visita local que ya no existe en servidor: ${local.uuid}`)
          await db.visitas.delete(local.id)
        }
      }
    }
  }
  
  // Traer registros actualizados del servidor
  let query = supabase.from('visitas').select('*').is('deleted_at', null)
  
  if (!forceFull) {
    const lastSync = cursorConBuffer('last_sync_at')
    query = query.gt('updated_at', lastSync)
  }
  
  const { data: remoteVisitas, error } = await query

  if (error) {
    console.error('[Sync] Error al traer visitas:', error)
    throw error
  }
  
  if (remoteVisitas && remoteVisitas.length > 0) {
    console.log(`[Sync] Recibidas ${remoteVisitas.length} visitas del servidor`)
    
    for (const remote of remoteVisitas) {
      const existing = await db.visitas.where('uuid').equals(remote.uuid).first()
      
      if (!existing) {
        // Nuevo registro - agregar
        await db.visitas.add({ 
          ...remote, 
          id: undefined, // Dejar que Dexie asigne nuevo id local
          sync_status: SYNC_STATUS.SYNCED 
        })
      } else if (existing.sync_status !== SYNC_STATUS.PENDING && new Date(remote.updated_at) > new Date(existing.updated_at || 0)) {
        // Actualizar si el remoto es más nuevo, pero no sobrescribir locales pendientes
        await db.visitas.update(existing.id, { 
          ...remote, 
          id: existing.id, // Mantener id local
          sync_status: SYNC_STATUS.SYNCED 
        })
      }
    }
  }
}

async function syncDeletions() {
  console.log('[Sync] Procesando eliminaciones...')
  let errors = []
  
  // Procesar eliminaciones de visitas
  const localDeletedVisitas = await db.visitas.where('deleted_at').above('').toArray()
  console.log(`[Sync] ${localDeletedVisitas.length} visitas marcadas para eliminación`)
  
  for (const item of localDeletedVisitas) {
    const { error } = await supabase
      .from('visitas')
      .update({ deleted_at: item.deleted_at, updated_at: new Date().toISOString() })
      .eq('uuid', item.uuid)
    if (error) {
      console.error('[Sync] Error al sincronizar eliminación de visita:', error)
      errors.push(error)
    } else {
      await db.visitas.delete(item.id)
    }
  }
  
  // Procesar eliminaciones de apicultores
  const localDeletedApicultores = await db.apicultores.where('deleted_at').above('').toArray()
  console.log(`[Sync] ${localDeletedApicultores.length} apicultores marcados para eliminación`)
  
  for (const item of localDeletedApicultores) {
    try {
      await sincronizarTumbaApicultor(item)
      // Conservar el registro local marcado como eliminado para evitar
      // que el mismo registro remoto vuelva a aparecer en el próximo pull.
      await db.apicultores.update(item.id, { sync_status: SYNC_STATUS.SYNCED })
    } catch (error) {
      console.error('[Sync] Error al sincronizar eliminación de apicultor:', error)
      errors.push(error)
    }
  }

  // Procesar eliminaciones de equipo técnico
  const localDeletedEquipo = await db.equipo_tecnico.where('deleted_at').above('').toArray()
  console.log(`[Sync] ${localDeletedEquipo.length} miembros de equipo marcados para eliminación`)

  for (const item of localDeletedEquipo) {
    const { error } = await supabase
      .from('equipo_tecnico')
      .update({ deleted_at: item.deleted_at, updated_at: new Date().toISOString() })
      .eq('uuid', item.uuid)
    if (error) {
      console.error('[Sync] Error al sincronizar eliminación de miembro:', error)
      errors.push(error)
    } else {
      await db.equipo_tecnico.update(item.id, { sync_status: SYNC_STATUS.SYNCED })
    }
  }

  if (errors.length > 0) {
    throw new Error(`${errors.length} eliminaciones no pudieron sincronizarse`)
  }
}

export function setupAutoSync() {
  if (autoSyncSetup) {
    console.log('[Sync] Auto-sync ya configurado, ignorando llamada duplicada')
    return
  }
  autoSyncSetup = true
  console.log('[Sync] Configurando auto-sync...')
  
  // Evento: volver a estar online
  window.addEventListener('online', () => {
    console.log('[Sync] Conexión restaurada, sincronizando...')
    setTimeout(() => syncAll(false), 500)
  })

  // Evento: cambio de visibilidad (usuario vuelve a la app)
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && navigator.onLine) {
      console.log('[Sync] App visible, sincronizando...')
      syncAll(false)
    }
  })

  // Evento: la ventana recupera el foco (volver a la pestaña/app de escritorio)
  window.addEventListener('focus', () => {
    if (navigator.onLine) syncAll(false)
  })

  // Tiempo real: cuando CUALQUIER dispositivo conectado guarda algo, los demás
  // dispositivos conectados lo reciben en segundos (sin esperar el ciclo de 60s).
  // Si la tabla no está en la publicación supabase_realtime, simplemente no llegan
  // eventos y el sync periódico/al abrir sigue siendo la garantía de respaldo.
  setupRealtime()

  // Sync INMEDIATO al iniciar la app
  if (navigator.onLine) {
    const lastSync = localStorage.getItem('last_sync_at')
    const hardResetDone = localStorage.getItem('hard_reset_done')
    const isNewDevice = !lastSync || !hardResetDone
    
    if (isNewDevice) {
      console.log('[Sync] Nuevo dispositivo detectado - ejecutando HARD RESET')
      // Usar setTimeout para no bloquear el inicio de la app
      setTimeout(() => hardResetAndSync(), 100)
    } else {
      console.log('[Sync] Sincronización normal al iniciar')
      syncAll(true) // Forzar full sync en cada inicio para asegurar consistencia
    }
  }

  // Sync periódico cada 60 segundos - full sync para garantizar consistencia
  setInterval(() => {
    if (navigator.onLine) syncAll(true)
  }, 60 * 1000)
}

let realtimeSetup = false
let realtimeDebounce = null

// Dispara una sincronización incremental con un pequeño retardo para agrupar
// varios eventos seguidos en un solo sync.
function triggerRealtimeSync() {
  if (realtimeDebounce) clearTimeout(realtimeDebounce)
  realtimeDebounce = setTimeout(() => {
    if (navigator.onLine) {
      console.log('[Sync] Cambio en tiempo real detectado, sincronizando...')
      syncAll(false)
    }
  }, 1200)
}

function setupRealtime() {
  if (realtimeSetup) return
  if (!isSupabaseConfigured() || !supabase) return
  realtimeSetup = true
  try {
    supabase
      .channel('pap-sync')
      .on('postgres_changes', { event: '*', schema: 'public', table: 'visitas' }, triggerRealtimeSync)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'apicultores' }, triggerRealtimeSync)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'equipo_tecnico' }, triggerRealtimeSync)
      .subscribe((status) => console.log('[Sync] Canal tiempo real:', status))
  } catch (err) {
    console.error('[Sync] No se pudo configurar tiempo real:', err)
  }
}

// Exponer funciones globales para debugging
if (typeof window !== 'undefined') {
  window.hardResetAndSync = hardResetAndSync
  window.forceFullSync = forceFullSync
  window.getSyncStatus = getSyncStatus
}

// Función para forzar sincronización completa (útil para debugging)
export async function forceFullSync() {
  console.log('[Sync] Forzando sincronización completa...')
  await syncAll(true)
}

// Función de HARD RESET - limpia todo local y trae desde servidor
export async function hardResetAndSync() {
  console.log('[Sync] HARD RESET - Limpiando base de datos local...')
  
  if (!isSupabaseConfigured() || !navigator.onLine) {
    console.error('[Sync] No se puede hacer hard reset sin conexión')
    return
  }
  
  isSyncing = true
  notifySyncListeners('syncing')
  
  try {
    // 1. Limpiar completamente las tablas locales
    await db.visitas.clear()
    await db.apicultores.clear()
    await db.equipo_tecnico.clear()
    console.log('[Sync] Base de datos local limpiada')
    
    // 2. Traer TODOS los datos desde Supabase
    console.log('[Sync] Trayendo todos los datos desde servidor...')
    
    // Traer todas las visitas no eliminadas
    const { data: remoteVisitas, error: errVisitas } = await supabase
      .from('visitas')
      .select('*')
      .is('deleted_at', null)
    
    if (errVisitas) {
      console.error('[Sync] Error trayendo visitas:', errVisitas)
    } else if (remoteVisitas) {
      console.log(`[Sync] Recibidas ${remoteVisitas.length} visitas`)
      for (const remote of remoteVisitas) {
        await db.visitas.add({
          ...remote,
          sync_status: SYNC_STATUS.SYNCED
        })
      }
    }
    
    // Traer todos los apicultores, incluidos los marcados como eliminados
    const { data: remoteApicultores, error: errApicultores } = await supabase
      .from('apicultores')
      .select('*')
    
    if (errApicultores) {
      console.error('[Sync] Error trayendo apicultores:', errApicultores)
    } else if (remoteApicultores) {
      console.log(`[Sync] Recibidos ${remoteApicultores.length} apicultores`)
      for (const remote of remoteApicultores) {
        await db.apicultores.add({
          ...remote,
          sync_status: SYNC_STATUS.SYNCED
        })
      }
    }
    
    // Traer todos los miembros del equipo técnico no eliminados
    const { data: remoteEquipo, error: errEquipo } = await supabase
      .from('equipo_tecnico')
      .select('*')
      .is('deleted_at', null)
    
    if (errEquipo) {
      console.error('[Sync] Error trayendo equipo técnico:', errEquipo)
    } else if (remoteEquipo) {
      console.log(`[Sync] Recibidos ${remoteEquipo.length} miembros de equipo técnico`)
      for (const remote of remoteEquipo) {
        await db.equipo_tecnico.add({
          ...remote,
          sync_status: SYNC_STATUS.SYNCED
        })
      }
    }
    
    // 3. Resetear timestamps
    localStorage.setItem('last_sync_at', new Date().toISOString())
    localStorage.setItem('last_sync_apicultores', new Date().toISOString())
    localStorage.setItem('last_sync_equipo_tecnico', new Date().toISOString())
    localStorage.setItem('hard_reset_done', new Date().toISOString())
    
    console.log('[Sync] Hard reset completado exitosamente')
    notifySyncListeners('synced')
    
    // 4. Recargar la página para aplicar cambios
    window.location.reload()
    
  } catch (err) {
    console.error('[Sync] Error en hard reset:', err)
    notifySyncListeners('error')
  } finally {
    isSyncing = false
  }
}

export async function getPendingCount() {
  const pendingVisitas = await db.visitas.where('sync_status').equals(SYNC_STATUS.PENDING).count()
  const pendingApicultores = await db.apicultores.where('sync_status').equals(SYNC_STATUS.PENDING).count()
  const pendingEquipo = await db.equipo_tecnico.where('sync_status').equals(SYNC_STATUS.PENDING).count()
  return pendingVisitas + pendingApicultores + pendingEquipo
}

// Función helper para verificar estado de sync
export async function getSyncStatus() {
  const visitasTotal = await db.visitas.count()
  const visitasSynced = await db.visitas.where('sync_status').equals(SYNC_STATUS.SYNCED).count()
  const visitasPending = await db.visitas.where('sync_status').equals(SYNC_STATUS.PENDING).count()
  
  const apicultoresTotal = await db.apicultores.count()
  const apicultoresSynced = await db.apicultores.where('sync_status').equals(SYNC_STATUS.SYNCED).count()
  const apicultoresPending = await db.apicultores.where('sync_status').equals(SYNC_STATUS.PENDING).count()

  const equipoTotal = await db.equipo_tecnico.count()
  const equipoSynced = await db.equipo_tecnico.where('sync_status').equals(SYNC_STATUS.SYNCED).count()
  const equipoPending = await db.equipo_tecnico.where('sync_status').equals(SYNC_STATUS.PENDING).count()
  
  return {
    visitas: { total: visitasTotal, synced: visitasSynced, pending: visitasPending },
    apicultores: { total: apicultoresTotal, synced: apicultoresSynced, pending: apicultoresPending },
    equipo_tecnico: { total: equipoTotal, synced: equipoSynced, pending: equipoPending },
    lastSync: localStorage.getItem('last_sync_at'),
    isOnline: navigator.onLine,
    isSyncing: isSyncing
  }
}
