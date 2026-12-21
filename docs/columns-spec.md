# Columnas propias (reemplazo de `@blocknote/xl-multi-column`)

**Por qué:** ese paquete es `GPL-3.0 OR PROPRIETARY` y viaja en el bundle web; impide publicar la wiki con licencia MIT. El resto de BlockNote es MPL-2.0.

**Regla de sala limpia:** nadie abrió el código del paquete GPL para escribir esto. La especificación sale de observar la app en el navegador, de nuestro contrato (`shared/contract.ts`) y del núcleo de BlockNote (MPL-2.0), que ya trae los estilos `.bn-block-column*`, el indicador de arrastre y los "layout blocks". No copies código del paquete GPL en `web/src/columns.ts`.

## Datos (no cambian)

- `columnList` (sin props) con 2+ `column`; `column` con `width` (peso relativo, default 1) y bloques adentro. Una `column` no contiene directamente otra `columnList` (sí dentro de los hijos de un bloque).
- DOM: `div.bn-block-column-list[style="display: flex;"] > div.bn-block-column[style="flex-grow: <width>;"]`.

## Comportamiento observado

- **Menú `/`:** 2, 3 o 4 columnas de peso 1; el cursor queda en la primera. Dentro de una columna, el bloque nuevo va después de toda la lista.
- **Soltar en un borde:** a la izquierda si `x` ≤ borde izquierdo del bloque; a la derecha en el último 10 % de su ancho. Indicador vertical de 5 px. Si el bloque está directo en una columna, el blanco es la columna.
  - Bloque normal: se envuelve en una lista de dos columnas (peso 1 y 1).
  - Columna: los pesos se normalizan a promedio 1 y entra una columna de peso 1.
  - La columna de origen que queda vacía se quita; si queda una sola, se deshace la lista.
  - No hace nada: sobre sí mismo o sus hijos, si es todo el contenido de esa columna, o si lo arrastrado incluye una lista de columnas.
- **Cambiar ancho:** zona de ±20 px sobre la división. Ancho nuevo = peso × (px + arrastre) / px; la vecina absorbe la diferencia (la suma no cambia); mínimo 0.5 cada una. No aplica a lectores.
- **Teclado y menú:** Enter en la última línea vacía de una columna sigue dentro de ella. La lista de columnas no tiene asa de arrastre propia (si la tuviera, "Eliminar" borraría todas las columnas). Un clic junto a la división sí pone el cursor en el texto.
- **Clases:** `bn-column-list-hovered` en la lista bajo el mouse, `bn-column-resize-border` en la columna a la izquierda de la división; se quedan durante el arrastre.
- **Copiar:** el HTML lleva las clases y estilos de arriba.

## Comprobado contra la versión anterior (21 dic 2026)

- Capturas de la misma página en ambas versiones, 0 píxeles distintos: 1440, 1024, 768, 640, 639 y 375 px; división resaltada (claro, oscuro y lector), asa de bloque, indicador al soltar y a medio arrastre (sin contar el texto que la versión anterior resaltaba al arrastrar).
- Diferencias a propósito: cambiar el ancho se deshace con un Cmd+Z (antes no se podía); al arrastrar la división ya no se selecciona texto; soltar en un borde algo que incluye columnas ya no lanza un error (sigue sin hacer nada).
