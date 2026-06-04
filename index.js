require('dotenv').config();
const cron = require('node-cron');
const express = require('express');
const cors = require('cors');
const { createClient } = require('@supabase/supabase-js');

// 1. Inicializar Express y Supabase
const app = express();
app.use(cors());
app.use(express.json()); // Permite a Node entender el JSON que envíe Samsara

const supabase = createClient(
    process.env.SUPABASE_URL,
    process.env.SUPABASE_KEY // Usa la service_role_key en el .env
);

// 2. Endpoint de prueba para asegurar que el servidor corre
app.get('/health', (req, res) => {
    res.status(200).json({ status: 'Servidor operativo', timestamp: new Date() });
});

// 3. Webhook para recibir alertas de Geocercas de Samsara
app.post('/api/samsara/geofence-alert', async (req, res) => {
    try {
        // Samsara enviará datos como el ID del vehículo y si entró o salió de la zona
        const { vehicleId, geofenceName, eventType } = req.body; 

        console.log(`Alerta de Samsara: Vehículo ${vehicleId} ${eventType} la zona ${geofenceName}`);

        // Ejemplo: Si la van entró a PANI, actualizamos su estado en Supabase
        if (eventType === 'entered') {
            
            // Buscar el ID de la parada (PANI o QUAD) basado en el nombre de la geocerca
            const { data: parada } = await supabase
                .from('paradas')
                .select('id')
                .eq('nombre', geofenceName)
                .single();

            if (parada) {
                // Actualizar la unidad: Ponerla "en_espera", asignarla a la parada y resetear pasajeros
                const { error } = await supabase
                    .from('unidades')
                    .update({ 
                        estado: 'en_espera',
                        parada_actual_id: parada.id,
                        pasajeros_contados: 0,
                        hora_primer_pasajero: null
                    })
                    .eq('id', vehicleId);

                if (error) throw error;
                console.log(`Unidad ${vehicleId} actualizada y lista en ${geofenceName}`);
            }
        }

        // Responder rápido a Samsara para que no marque error de timeout
        res.status(200).json({ success: true });

    } catch (error) {
        console.error('Error procesando el webhook:', error);
        res.status(500).json({ error: 'Error interno del servidor' });
    }
});
// --- LÓGICA DE NEGOCIO: BLOQUE CONTINUO ---

// Función auxiliar para despachar la unidad
async function despacharUnidad(vanId, motivo) {
    const { error } = await supabase
        .from('unidades')
        .update({ 
            estado: 'en_ruta',
            parada_actual_id: null // Libera el espacio en el corporativo
        })
        .eq('id', vanId);

    if (error) {
        console.error(`Error despachando unidad ${vanId}:`, error);
    } else {
        console.log(`🚐 Unidad ${vanId} despachada a ruta. Motivo: ${motivo}`);
    }
}

// Bucle de monitoreo: Revisa cada 30 segundos si alguna van debe salir
setInterval(async () => {
    try {
        // Buscar vans que están esperando y tienen al menos 1 pasajero
        const { data: unidades, error } = await supabase
            .from('unidades')
            .select('*')
            .eq('estado', 'en_espera')
            .gt('pasajeros_contados', 0)
            .not('hora_primer_pasajero', 'is', null);

        if (error) throw error;

        const ahora = new Date();
        const CAPACIDAD_MAXIMA = 15; // Ajusta este número según el tamaño de la van

        for (const van of unidades) {
            // Calcular cuántos minutos han pasado desde el primer pasajero
            const horaPrimerPasajero = new Date(van.hora_primer_pasajero);
            const diferenciaMinutos = (ahora - horaPrimerPasajero) / 1000 / 60;

            // Escenario 1: Se llenó la unidad
            if (van.pasajeros_contados >= CAPACIDAD_MAXIMA) {
                await despacharUnidad(van.id, 'Capacidad llena');
            } 
            // Escenario 2: Pasaron 5 minutos desde el primer abordaje
            else if (diferenciaMinutos >= 5) {
                await despacharUnidad(van.id, 'Tiempo límite de 5 minutos alcanzado');
            }
        }
    } catch (err) {
        console.error('Error en el monitor de 5 minutos:', err);
    }
}, 30000); // 30000 ms = 30 segundos
// Endpoint para simular que un pasajero aborda la unidad
app.post('/api/abordaje', async (req, res) => {
    const { vehicleId } = req.body;

    try {
        // 1. Obtener la información actual de la unidad
        const { data: van, error: fetchError } = await supabase
            .from('unidades')
            .select('*')
            .eq('id', vehicleId)
            .single();

        if (fetchError || !van) return res.status(404).json({ error: 'Unidad no encontrada' });

        const nuevosPasajeros = van.pasajeros_contados + 1;
        
        // 2. Si es el primer pasajero, registrar la hora exacta
        const horaPrimerPasajero = nuevosPasajeros === 1 ? new Date() : van.hora_primer_pasajero;

        // 3. Actualizar la base de datos
        const { error: updateError } = await supabase
            .from('unidades')
            .update({
                pasajeros_contados: nuevosPasajeros,
                hora_primer_pasajero: horaPrimerPasajero
            })
            .eq('id', vehicleId);

        if (updateError) throw updateError;

        console.log(`Pasajero a bordo de ${vehicleId}. Total: ${nuevosPasajeros}`);
        res.status(200).json({ success: true, totalPasajeros: nuevosPasajeros });

    } catch (error) {
        console.error('Error en abordaje:', error);
        res.status(500).json({ error: 'Error interno' });
    }
});
// --- LÓGICA DE NEGOCIO: BLOQUE DE INTERVALOS Y CIERRE ---

// 1. Cron Job: Despacho cada 15 minutos (De 09:00 a 12:30)
// Se ejecuta en el minuto 0, 15, 30 y 45 de cada hora, de lunes a viernes
cron.schedule('0,15,30,45 * * * 1-5', async () => {
    const ahora = new Date();
    // Ajustar a la zona horaria local si es necesario
    const hora = ahora.getHours();
    const minutos = ahora.getMinutes();

    // Validar estrictamente si estamos en la ventana de 09:00 a 12:30
    const esHorarioIntervalos = (hora >= 9 && hora < 12) || (hora === 12 && minutos <= 30);

    if (esHorarioIntervalos) {
        console.log(`⏰ Revisión de intervalos activa: ${hora}:${minutos}`);
        try {
            // Buscar unidades en espera
            const { data: unidades, error } = await supabase
                .from('unidades')
                .select('*')
                .eq('estado', 'en_espera');

            if (error) throw error;

            for (const van of unidades) {
                if (van.pasajeros_contados > 0) {
                    await despacharUnidad(van.id, 'Salida programada cada 15 min (con pasajeros)');
                } else {
                    console.log(`🚐 Unidad ${van.id} se queda en espera (0 pasajeros)`);
                }
            }
        } catch (err) {
            console.error('Error en Cron Job de 15 minutos:', err);
        }
    }
});

// 2. Cron Job: Apagado de privacidad a las 15:00 hrs
// Se ejecuta exactamente a las 15:00, de lunes a viernes
cron.schedule('0 15 * * 1-5', async () => {
    console.log('🛑 15:00 hrs: Iniciando apagado general por privacidad...');
    try {
        const { error } = await supabase
            .from('unidades')
            .update({ 
                estado: 'fuera_de_servicio',
                parada_actual_id: null,
                pasajeros_contados: 0,
                hora_primer_pasajero: null
            })
            // Actualiza todas las que no estén ya fuera de servicio
            .neq('estado', 'fuera_de_servicio'); 

        if (error) throw error;
        console.log('✅ Todas las unidades puestas fuera de servicio. Mapa limpio.');
    } catch (err) {
        console.error('Error en el cierre de turno a las 15:00:', err);
    }
});

// 4. Levantar el servidor
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`🚀 Motor logístico corriendo en el puerto ${PORT}`);
});