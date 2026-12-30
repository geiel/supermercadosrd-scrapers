# Vigencia declarada de las ofertas

## Activación

Aplicar `migrations/20261230_capture_promotion_ends.sql` antes de desplegar los
scrapers. El archivo crea el historial y una tabla con la hora de la última lectura por oferta y por sucursal en las respuestas parciales. Los procesos que
guardan precios necesitan permisos de lectura, inserción y actualización sobre
ambas tablas. El historial empieza con las siguientes lecturas. Los precios antiguos
por sí solos no permiten reconstruir qué fecha anunció la tienda.

El flujo individual y los lotes escriben en `product_promotion_history`, incluso
cuando el precio no cambia. Se guarda el precio de la oferta, el precio anterior,
el campo de origen y la sucursal externa. La sucursal vacía indica el precio
en línea sin sucursal identificada. Las filas de inventario de CCN no aportan
un precio por tienda. Una respuesta parcial de Bravo o Garrido solo actualiza
la sucursal cotizada.

- `firstSeenAt` y `lastSeenAt` delimitan las observaciones coincidentes, con la
  hora de inicio de la escritura del resultado o lote.
- Un cambio del precio, precio anterior, origen o fecha cierra la versión en
  `supersededAt` y abre otra. Si se retira la fecha, desaparece la rebaja o se
  oculta la oferta, se cierra la versión. Una consulta fallida que deja la
  oferta visible mantiene la última observación. Si la consulta de respaldo
  no pidió el vencimiento y el precio no cambió, conserva la vigencia anterior
  sin renovar su fecha de lectura. Una fecha explícitamente nula la retira.
- `endsOn` conserva el día comunicado por CCN sin atribuirle una hora.
  `endsAt` contiene un instante con zona. Se puede presentar en
  `America/Santo_Domingo`. Se descartan fechas mal formadas.
- Una versión abierta indica la última declaración observada. La tienda puede
  mantener el precio después de la fecha o retirarlo antes. Para Fundita hay
  que volver a comprobar precio, disponibilidad, sucursal y frescura de la
  observación. La captura no dispara avisos.

## Verificación del 30 de diciembre de 2026

Muestras elegidas entre productos rebajados. Los instantes se expresan en UTC.
Las fechas de calendario aparecen sin hora.

| Supermercado | Referencia | Sucursal | RD$ antes → oferta | Fin declarado | Campo |
|---|---|---|---|---|---|
| Nacional | 2241487 | en línea | 359.95 → 289.95 | 2026-12-31 | special_to_date |
| Jumbo | 3352504 | en línea | 1985 → 1191 | 2026-12-31 | special_to_date |
| Merca Jumbo | 2241567 | en línea | 174 → 154 | 2027-01-03 | special_to_date |
| Bravo | 27722 | 1000 | 79 → 76 | 2027-01-31 23:59:59Z | ffinArticuloTiendaOferta |
| Supermix | 812998 | en línea | 80 → 68 | 2027-01-01 03:59:59Z | pricing.promotion.ends_at |
| Plaza Lama | 99176133865 | PL08-D | 439 → 334 | 2027-03-01 22:00:02Z | promotion.endDateTime |
| Garrido | 300169 | GAD | 895 → 735 | 2027-01-30 19:37:59Z | promotion.endDateTime |

Se consultaron directamente los catálogos de las primeras cinco cadenas.
Para [Plaza Lama](https://plazalama.com.do/p/desinfectante-fabuloso-alternativa-al-cloro-378lt-99176133865)
y [Garrido](https://www.garrido.com.do/p/300169) se reprodujeron los objetos
de producto publicados en las fichas, con sus respectivas referencias de
tienda, dentro de la respuesta GraphQL de prueba. Falta verificar el campo con
el endpoint configurado del proceso de producción. La prueba de persistencia
ejecuta la migración y las consultas en PostgreSQL en memoria con datos sintéticos.

## Sirena

La [tienda](https://www.sirena.do/ofertas-insuperables) enlaza el
[encarte de Año Nuevo](https://issuu.com/pagesbbdo/docs/sirena_encarte_a_o_nuevo_).
La [portada](https://image.isu.pub/261229130605-a8b8a87bfd04d023b580fd7fcc8394eb/jpg/page_1.jpg)
anuncia vigencia del 28 de diciembre de 2026 al 4 de enero de 2027. Ejemplos
del vendedor 1, canal 1, que coinciden con el precio previo y el rebajado
de las variedades ilustradas en la portada.

| SKU | Ficha | RD$ antes → oferta | PriceValidUntil |
|---|---|---|---|
| 9671 | [Cereser uva sin alcohol, 660 ml](https://www.sirena.do/cereser-sidra-uva-s-a-660-ml-1266035/p) | 195 → 159 | 2027-12-30 |
| 8814 | [Frontera Merlot, 750 ml](https://www.sirena.do/frontera-vino-merlot-0-75-lt-1070896/p) | 615 → 495 | 2027-12-30 |
| 8822 | [Frontera Rosé, 750 ml](https://www.sirena.do/frontera-vino-rose-0-75-lt-1028995/p) | 615 → 495 | 2027-12-30 |

El [Merlot de 1.5 L](https://www.sirena.do/frontera-vino-merlot-1-5-lt-1070897/p)
costaba RD$983.20, antes RD$1,229. Extenderle la fecha por nombre sería un error.
El folleto limita ambas ofertas a variedades seleccionadas y no da un ID de SKU.

Las búsquedas de arroz, aceite y café devolvieron 150 combinaciones distintas
de SKU y vendedor con precio positivo. Las 19 rebajadas y las 131 restantes
tenían PriceValidUntil en diciembre de 2027. Las 19 carecían de información de
promoción en Teasers, PromotionTeasers y DiscountHighLight. Una simulación de
checkout de cinco productos rebajados encontrados al buscar leche (SKU 9226,
21466, 9657, 9726 y 19213) devolvió los descuentos, sin identificadores de
beneficios, etiquetas de descuento ni campañas. El SKU 9226 mostraba
12:00:43 UTC en la ficha y 12:26:06 UTC en la simulación para el 30 de
diciembre de 2027. Estos datos descartan el uso general de esa fecha como
vencimiento. Una colección también puede persistir tras su vigencia.

### Vías de captura

1. Con acceso autorizado del comercio, consultar las
   [promociones de VTEX](https://developers.vtex.com/docs/api-reference/promotions-and-taxes-api)
   y sus condiciones, incluido el fin de campaña. Comprobar también
   [precios fijos programados](https://developers.vtex.com/docs/guides/scheduling-prices-for-a-range-of-hours)
   y su fecha final en `fixedPrices[].dateRange.to`. El descuento puede proceder
   de cualquiera de los dos mecanismos. Validar SKU, vendedor, canal, cantidad y
   condiciones antes de atribuir el precio a una campaña.
2. Para una captura pública parcial, descubrir encartes desde el menú, guardar
   URL, página y fechas impresas, revisar excepciones por página o producto y
   cruzar marca, variedad, contenido, precio previo y rebajado con el catálogo.
   Revisar manualmente coincidencias dudosas, promociones condicionadas y
   diferencias entre tienda física y canal en línea. Mantener separadas las
   fechas de campaña y las confirmadas por SKU.

El código deja Sirena fuera de la captura automática mientras falte esa vinculación.
