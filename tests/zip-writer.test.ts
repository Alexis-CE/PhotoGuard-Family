import { unzipSync } from 'fflate';
import { describe, expect, it, vi } from 'vitest';
import {
  createZip,
  uniqueZipNames,
  validateZipEntryName,
  ZIP_FORMAT_MAX_BYTES,
  ZIP_MAX_ENTRIES,
  ZipError,
  type ZipErrorCode,
  type ZipInputEntry
} from '../src/lib/services/zipWriter';

// ---------------------------------------------------------------------------------------------
// Lector ZIP INDEPENDIENTE de fflate (según PKWARE APPNOTE): valida la estructura del archivo
// generado sin confiar en la misma librería que lo escribió.
// ---------------------------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

interface ParsedEntry {
  name: string;
  data: Uint8Array;
  method: number;
  flags: number;
  crc: number;
  compressedSize: number;
  size: number;
  localOffset: number;
  dosTime: number;
  dosDate: number;
}

function readZip(bytes: Uint8Array): { entries: ParsedEntry[]; comment: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= 0; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('sin EOCD');
  const total = view.getUint16(eocd + 10, true);
  const cdSize = view.getUint32(eocd + 12, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  const comment = view.getUint16(eocd + 20, true);
  if (view.getUint16(eocd + 8, true) !== total) throw new Error('entradas por disco ≠ total');
  if (cdOffset + cdSize !== eocd) throw new Error('el directorio central no termina donde empieza el EOCD');

  const entries: ParsedEntry[] = [];
  let p = cdOffset;
  for (let i = 0; i < total; i++) {
    if (view.getUint32(p, true) !== 0x02014b50) throw new Error('firma de directorio central inválida');
    const flags = view.getUint16(p + 8, true);
    const method = view.getUint16(p + 10, true);
    const dosTime = view.getUint16(p + 12, true);
    const dosDate = view.getUint16(p + 14, true);
    const crc = view.getUint32(p + 16, true);
    const compressedSize = view.getUint32(p + 20, true);
    const size = view.getUint32(p + 24, true);
    const nameLength = view.getUint16(p + 28, true);
    const extraLength = view.getUint16(p + 30, true);
    const commentLength = view.getUint16(p + 32, true);
    const localOffset = view.getUint32(p + 42, true);
    const name = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(p + 46, p + 46 + nameLength));
    p += 46 + nameLength + extraLength + commentLength;

    // Cabecera local: debe coincidir con la del directorio central.
    if (view.getUint32(localOffset, true) !== 0x04034b50) throw new Error('firma local inválida');
    const localFlags = view.getUint16(localOffset + 6, true);
    const localMethod = view.getUint16(localOffset + 8, true);
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const localName = new TextDecoder().decode(bytes.subarray(localOffset + 30, localOffset + 30 + localNameLength));
    if (localName !== name) throw new Error(`nombre local ≠ central (${localName} / ${name})`);
    if (localMethod !== method || localFlags !== flags) throw new Error('método o flags locales ≠ central');
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    const data = bytes.subarray(dataStart, dataStart + compressedSize);

    // Con el bit 3 (descriptor de datos) el CRC y los tamaños van tras los datos.
    if (flags & 0x08) {
      let d = dataStart + compressedSize;
      if (view.getUint32(d, true) === 0x08074b50) d += 4;
      if (view.getUint32(d, true) !== crc) throw new Error('CRC del descriptor ≠ central');
      if (view.getUint32(d + 4, true) !== compressedSize || view.getUint32(d + 8, true) !== size) {
        throw new Error('tamaños del descriptor ≠ central');
      }
    } else if (view.getUint32(localOffset + 14, true) !== crc) {
      throw new Error('CRC local ≠ central');
    }
    entries.push({ name, data, method, flags, crc, compressedSize, size, localOffset, dosTime, dosDate });
  }
  return { entries, comment };
}

const toBytes = async (blob: Blob) => new Uint8Array(await blob.arrayBuffer());
const bytesOf = (length: number, seed = 7) => Uint8Array.from({ length }, (_, i) => (i * seed + (i >> 8)) & 0xff);
const blobOf = (bytes: Uint8Array, type: string) => new Blob([bytes as BlobPart], { type });

/** JPEG y PNG sintéticos con su firma real (el contenido en sí no se decodifica). */
const jpegBytes = (length: number) => {
  const bytes = bytesOf(length, 31);
  bytes.set([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
  bytes.set([0xff, 0xd9], length - 2);
  return bytes;
};
const pngBytes = (length: number) => {
  const bytes = bytesOf(length, 13);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return bytes;
};

const FIXED_DATE = new Date(2026, 10, 24, 18, 30, 10);

async function expectZipError(promise: Promise<unknown>, code: ZipErrorCode, message?: RegExp) {
  const error = await promise.then(
    () => null,
    (e: unknown) => e
  );
  expect(error).toBeInstanceOf(ZipError);
  expect((error as ZipError).code).toBe(code);
  if (message) expect((error as ZipError).message).toMatch(message);
}

describe('createZip: un archivo', () => {
  it('crea un ZIP válido con un JPEG y los datos intactos', async () => {
    const jpeg = jpegBytes(5000);
    const result = await createZip([{ name: 'pg-261124-001.jpg', data: blobOf(jpeg, 'image/jpeg') }], { now: FIXED_DATE });
    expect(result.blob.type).toBe('application/zip');
    const { entries } = readZip(await toBytes(result.blob));
    expect(entries).toHaveLength(1);
    expect(entries[0].name).toBe('pg-261124-001.jpg');
    expect(entries[0].data).toEqual(jpeg);
    expect(result.entries).toEqual([{ requestedName: 'pg-261124-001.jpg', name: 'pg-261124-001.jpg', size: 5000, crc32: crc32(jpeg) }]);
    expect(result.totalBytes).toBe(5000);
    expect(result.renamed).toBe(0);
  });
});

describe('createZip: varios archivos (JPEG y PNG)', () => {
  it('conserva el orden, los nombres y el contenido de cada archivo', async () => {
    const files = [
      { name: 'pg-261124-001.jpg', bytes: jpegBytes(30_000), type: 'image/jpeg' },
      { name: 'pg-261124-002.png', bytes: pngBytes(48_000), type: 'image/png' },
      { name: 'pg-261124-003.jpg', bytes: jpegBytes(1234), type: 'image/jpeg' }
    ];
    const result = await createZip(
      files.map((f) => ({ name: f.name, data: blobOf(f.bytes, f.type) })),
      { now: FIXED_DATE }
    );
    const { entries } = readZip(await toBytes(result.blob));
    expect(entries.map((e) => e.name)).toEqual(files.map((f) => f.name));
    entries.forEach((entry, i) => expect(entry.data).toEqual(files[i].bytes));
    expect(result.totalBytes).toBe(30_000 + 48_000 + 1234);
  });

  it('lee Blobs mayores que el tramo de lectura (1 MiB) sin corromperlos', async () => {
    const big = jpegBytes(3 * 1024 * 1024 + 123);
    const result = await createZip([{ name: 'grande.jpg', data: blobOf(big, 'image/jpeg') }]);
    const { entries } = readZip(await toBytes(result.blob));
    expect(entries[0].size).toBe(big.length);
    expect(entries[0].data).toEqual(big);
    expect(entries[0].crc).toBe(crc32(big));
  });

  it('cada archivo conserva su nombre aunque haya entradas sin contenido en medio', async () => {
    const result = await createZip([
      { name: 'a.jpg', data: blobOf(jpegBytes(100), 'image/jpeg') },
      { name: 'vacio.png', data: new Blob([]) },
      { name: 'b.png', data: blobOf(pngBytes(100), 'image/png') }
    ]);
    const { entries } = readZip(await toBytes(result.blob));
    expect(entries.map((e) => [e.name, e.size])).toEqual([['a.jpg', 100], ['vacio.png', 0], ['b.png', 100]]);
  });
});

describe('createZip: STORE (sin compresión)', () => {
  it('usa el método 0 y guarda los datos tal cual, aunque sean muy compresibles', async () => {
    const zeros = new Uint8Array(500_000); // se comprimiría enormemente con DEFLATE
    const result = await createZip([{ name: 'ceros.png', data: blobOf(zeros, 'image/png') }]);
    const { entries } = readZip(await toBytes(result.blob));
    expect(entries[0].method).toBe(0);
    expect(entries[0].compressedSize).toBe(entries[0].size);
    expect(result.blob.size).toBeGreaterThan(500_000);
    expect(result.blob.size).toBeLessThan(500_000 + 400); // solo cabeceras
  });
});

describe('createZip: integridad (lectura de vuelta, CRC32 y tamaños)', () => {
  it('el CRC32 y los tamaños del directorio coinciden con los datos reales', async () => {
    const inputs = [jpegBytes(7777), pngBytes(65_536), bytesOf(1), new Uint8Array(0)];
    const result = await createZip(
      inputs.map((bytes, i) => ({ name: `f${i}.bin.jpg`, data: blobOf(bytes, 'image/jpeg') })),
      { now: FIXED_DATE }
    );
    const { entries } = readZip(await toBytes(result.blob));
    entries.forEach((entry, i) => {
      expect(entry.size).toBe(inputs[i].length);
      expect(entry.compressedSize).toBe(inputs[i].length);
      expect(entry.crc).toBe(crc32(inputs[i]));
      expect(crc32(entry.data)).toBe(entry.crc);
      expect(result.entries[i].crc32).toBe(entry.crc);
    });
  });

  it('las entradas no se superponen y cubren el archivo hasta el directorio central', async () => {
    const result = await createZip([
      { name: 'a.jpg', data: blobOf(jpegBytes(1000), 'image/jpeg') },
      { name: 'b.jpg', data: blobOf(jpegBytes(2000), 'image/jpeg') }
    ]);
    const { entries } = readZip(await toBytes(result.blob));
    expect(entries[0].localOffset).toBe(0);
    expect(entries[1].localOffset).toBeGreaterThan(entries[0].localOffset + 1000);
  });

  it('también lo lee fflate (unzipSync) con los mismos datos', async () => {
    const jpeg = jpegBytes(20_000);
    const png = pngBytes(10_000);
    const result = await createZip([
      { name: 'x.jpg', data: blobOf(jpeg, 'image/jpeg') },
      { name: 'y.png', data: blobOf(png, 'image/png') }
    ]);
    const unzipped = unzipSync(await toBytes(result.blob));
    expect(Object.keys(unzipped)).toEqual(['x.jpg', 'y.png']);
    expect(unzipped['x.jpg']).toEqual(jpeg);
    expect(unzipped['y.png']).toEqual(png);
  });

  it('marca UTF-8 (bit 11) en los nombres con acentos o caracteres no latinos y se leen bien', async () => {
    const names = ['canción ñandú.jpg', '日本語.png', 'plain.jpg'];
    const result = await createZip(names.map((name) => ({ name, data: blobOf(bytesOf(10), 'image/jpeg') })));
    const { entries } = readZip(await toBytes(result.blob));
    expect(entries.map((e) => e.name)).toEqual(names);
    expect(entries[0].flags & 0x800).toBe(0x800);
    expect(entries[1].flags & 0x800).toBe(0x800);
  });

  it('guarda la fecha indicada (formato DOS) y es determinista con la misma fecha', async () => {
    const input = [{ name: 'a.jpg', data: blobOf(jpegBytes(500), 'image/jpeg') }];
    const a = await toBytes((await createZip(input, { now: FIXED_DATE })).blob);
    const b = await toBytes((await createZip(input, { now: FIXED_DATE })).blob);
    expect(a).toEqual(b);
    const { entries } = readZip(a);
    const dosDate = entries[0].dosDate;
    expect([1980 + (dosDate >> 9), (dosDate >> 5) & 0xf, dosDate & 0x1f]).toEqual([2026, 11, 24]);
    expect(entries[0].dosTime >> 11).toBe(18);
  });
});

describe('createZip: archivos vacíos', () => {
  it('admite un archivo de 0 bytes (CRC 0, tamaños 0)', async () => {
    const result = await createZip([{ name: 'vacio.jpg', data: new Blob([]) }]);
    const { entries } = readZip(await toBytes(result.blob));
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ name: 'vacio.jpg', size: 0, compressedSize: 0, crc: 0 });
    expect(result.entries[0]).toMatchObject({ size: 0, crc32: 0 });
  });

  it('una lista vacía se rechaza con un error claro', async () => {
    await expectZipError(createZip([]), 'empty-input', /No hay archivos/);
  });
});

describe('createZip: nombres duplicados', () => {
  it('por defecto los renombra con (2), (3)… antes de la extensión, sin perder datos', async () => {
    const a = jpegBytes(100);
    const b = jpegBytes(200);
    const c = jpegBytes(300);
    const result = await createZip([
      { name: 'foto.jpg', data: blobOf(a, 'image/jpeg') },
      { name: 'foto.jpg', data: blobOf(b, 'image/jpeg') },
      { name: 'foto.jpg', data: blobOf(c, 'image/jpeg') }
    ]);
    const { entries } = readZip(await toBytes(result.blob));
    expect(entries.map((e) => e.name)).toEqual(['foto.jpg', 'foto (2).jpg', 'foto (3).jpg']);
    expect(entries.map((e) => e.data)).toEqual([a, b, c]);
    expect(result.renamed).toBe(2);
    expect(result.entries.map((e) => e.requestedName)).toEqual(['foto.jpg', 'foto.jpg', 'foto.jpg']);
  });

  it('no distingue mayúsculas ni formas Unicode equivalentes (Windows/macOS las tratan como el mismo archivo)', () => {
    expect(uniqueZipNames(['Foto.JPG', 'foto.jpg'])).toEqual(['Foto.JPG', 'foto (2).jpg']);
    const nfc = 'caf\u00e9.jpg';
    const nfd = 'cafe\u0301.jpg';
    const [first, second] = uniqueZipNames([nfc, nfd]);
    expect(first).toBe(nfc);
    expect(second).not.toBe(nfd);
    expect(second.normalize('NFC')).toBe('caf\u00e9 (2).jpg');
  });

  it('el renombrado no choca con un nombre que ya existe o que viene después', () => {
    expect(uniqueZipNames(['a.jpg', 'a.jpg', 'a (2).jpg'])).toEqual(['a.jpg', 'a (3).jpg', 'a (2).jpg']);
    expect(uniqueZipNames(['a.jpg', 'a (2).jpg', 'a.jpg'])).toEqual(['a.jpg', 'a (2).jpg', 'a (3).jpg']);
  });

  it('nombres sin extensión o con extensión rara también se renombran', () => {
    expect(uniqueZipNames(['sin-extension', 'sin-extension'])).toEqual(['sin-extension', 'sin-extension (2)']);
    expect(uniqueZipNames(['.oculto', '.oculto'])).toEqual(['.oculto', '.oculto (2)']);
  });

  it("con onDuplicate: 'error' rechaza el duplicado sin leer datos", async () => {
    const slice = vi.fn();
    const spyBlob = new Blob(['x']);
    spyBlob.slice = slice;
    await expectZipError(
      createZip(
        [
          { name: 'a.jpg', data: spyBlob },
          { name: 'A.jpg', data: spyBlob }
        ],
        { onDuplicate: 'error' }
      ),
      'duplicate-name',
      /repetido/
    );
    expect(slice).not.toHaveBeenCalled();
  });

  it('un lote de 50 nombres consecutivos del lote no necesita renombrar nada', async () => {
    const entries: ZipInputEntry[] = Array.from({ length: 50 }, (_, i) => ({
      name: `pg-261124-${String(i + 1).padStart(3, '0')}.jpg`,
      data: blobOf(bytesOf(10 + i), 'image/jpeg')
    }));
    const result = await createZip(entries);
    expect(result.renamed).toBe(0);
    expect(readZip(await toBytes(result.blob)).entries).toHaveLength(50);
  });
});

describe('nombres inválidos y rutas maliciosas', () => {
  const invalid: [string, string][] = [
    ['vacío', ''],
    ['solo espacios', '   '],
    ['espacio al final', 'foto.jpg '],
    ['espacio al inicio', ' foto.jpg'],
    ['punto', '.'],
    ['doble punto', '..'],
    ['traversal relativo', '../evil.jpg'],
    ['traversal anidado', 'a/../../evil.jpg'],
    ['traversal con barra invertida', '..\\evil.jpg'],
    ['ruta absoluta POSIX', '/etc/passwd'],
    ['ruta absoluta Windows', 'C:\\Windows\\evil.jpg'],
    ['unidad sin barra', 'C:evil.jpg'],
    ['UNC', '\\\\servidor\\recurso\\a.jpg'],
    ['carpeta', 'carpeta/foto.jpg'],
    ['carpeta con barra invertida', 'carpeta\\foto.jpg'],
    ['doble punto dentro del nombre', 'a..b.jpg'],
    ['termina en punto', 'foto.'],
    ['carácter nulo', 'foto\u0000.jpg'],
    ['salto de línea', 'foto\n.jpg'],
    ['tabulador', 'foto\t.jpg'],
    ['DEL', 'foto\u007f.jpg'],
    ['control C1', 'foto\u0085.jpg'],
    ['menor que', 'a<b.jpg'],
    ['dos puntos (flujo NTFS)', 'foto.jpg:stream'],
    ['comillas', 'a"b.jpg'],
    ['tubería', 'a|b.jpg'],
    ['interrogación', 'a?.jpg'],
    ['asterisco', 'a*.jpg'],
    ['reservado CON', 'CON'],
    ['reservado con extensión', 'nul.jpg'],
    ['reservado COM1', 'com1.png'],
    ['reservado LPT9', 'LPT9.txt'],
    ['override bidireccional (oculta la extensión)', 'foto\u202egpj.exe'],
    ['espacio de ancho cero', 'fo\u200bto.jpg'],
    ['BOM', '\ufefffoto.jpg'],
    ['sustituto Unicode suelto', 'foto\ud800.jpg'],
    ['demasiado largo', `${'a'.repeat(300)}.jpg`],
    ['demasiado largo en bytes UTF-8', `${'ñ'.repeat(130)}.jpg`]
  ];

  it.each(invalid)('rechaza: %s', async (_label, name) => {
    expect(validateZipEntryName(name)).toEqual(expect.any(String));
    const slice = vi.fn();
    const blob = new Blob(['x']);
    blob.slice = slice;
    await expectZipError(createZip([{ name, data: blob }]), 'invalid-name', /Nombre no válido/);
    expect(slice).not.toHaveBeenCalled(); // se valida antes de leer ningún dato
  });

  it('un solo nombre inválido invalida todo el ZIP (no se genera un archivo parcial)', async () => {
    await expectZipError(
      createZip([
        { name: 'bien.jpg', data: blobOf(bytesOf(5), 'image/jpeg') },
        { name: '../mal.jpg', data: blobOf(bytesOf(5), 'image/jpeg') }
      ]),
      'invalid-name',
      /mal\.jpg/
    );
  });

  it('un nombre que no es texto se rechaza', () => {
    expect(validateZipEntryName(undefined)).toMatch(/no es texto/);
    expect(validateZipEntryName(42)).toMatch(/no es texto/);
  });

  it.each([
    'pg-261124-001.jpg',
    'pg-261124-050.png',
    'foto con espacios (2).jpg',
    'canción ñandú.jpg',
    '日本語.png',
    '😀.jpg',
    '.oculto',
    'a.b.c.jpg',
    'conexion.jpg', // empieza como CON pero no es reservado
    `${'a'.repeat(251)}.jpg`.slice(0, 255)
  ])('acepta un nombre normal: %s', (name) => {
    expect(validateZipEntryName(name)).toBeNull();
  });
});

describe('límites y errores', () => {
  const small = () => blobOf(bytesOf(10), 'image/jpeg');

  it('rechaza más archivos del máximo, sin leer datos', async () => {
    const slice = vi.fn();
    const blob = new Blob(['x']);
    blob.slice = slice;
    const entries = Array.from({ length: 4 }, (_, i) => ({ name: `f${i}.jpg`, data: blob }));
    await expectZipError(createZip(entries, { maxEntries: 3 }), 'too-many-files', /máximo 3/);
    expect(slice).not.toHaveBeenCalled();
  });

  it('el máximo por defecto de archivos es 1000 y el formato clásico no pasa de 65 535', async () => {
    expect(ZIP_MAX_ENTRIES).toBe(1000);
    const entries = Array.from({ length: 1001 }, (_, i) => ({ name: `f${i}.jpg`, data: new Blob([]) }));
    await expectZipError(createZip(entries), 'too-many-files');
    // Un maxEntries mayor que el del formato se recorta al del formato.
    const many = Array.from({ length: 65_536 }, (_, i) => ({ name: `f${i}.jpg`, data: new Blob([]) }));
    await expectZipError(createZip(many, { maxEntries: 1_000_000 }), 'too-many-files', /65535/);
  });

  it('rechaza si la suma de datos supera el máximo, antes de leer', async () => {
    await expectZipError(
      createZip(
        [
          { name: 'a.jpg', data: blobOf(bytesOf(600), 'image/jpeg') },
          { name: 'b.jpg', data: blobOf(bytesOf(600), 'image/jpeg') }
        ],
        { maxTotalBytes: 1000 }
      ),
      'too-large',
      /1000 bytes/
    );
  });

  it('acepta justo en el límite', async () => {
    const result = await createZip([{ name: 'a.jpg', data: blobOf(bytesOf(1000), 'image/jpeg') }], { maxTotalBytes: 1000 });
    expect(result.totalBytes).toBe(1000);
  });

  it('un archivo de más de 4 GiB (límite del formato sin ZIP64) se rechaza aunque se pida un máximo mayor', async () => {
    const huge = new Blob([]);
    Object.defineProperty(huge, 'size', { value: ZIP_FORMAT_MAX_BYTES + 1 });
    await expectZipError(createZip([{ name: 'enorme.jpg', data: huge }], { maxTotalBytes: Number.MAX_SAFE_INTEGER }), 'too-large', /demasiado grande/);
  });

  it('la suma nunca puede superar 4 GiB aunque se pida un máximo mayor', async () => {
    const half = () => {
      const blob = new Blob([]);
      Object.defineProperty(blob, 'size', { value: 3 * 1024 ** 3 });
      return blob;
    };
    await expectZipError(
      createZip(
        [
          { name: 'a.jpg', data: half() },
          { name: 'b.jpg', data: half() }
        ],
        { maxTotalBytes: Number.MAX_SAFE_INTEGER }
      ),
      'too-large'
    );
  });

  it('rechaza entradas que no son Blob', async () => {
    await expectZipError(createZip([{ name: 'a.jpg', data: 'texto' as unknown as Blob }]), 'invalid-entry');
    await expectZipError(createZip([null as unknown as ZipInputEntry]), 'invalid-entry');
  });

  it('si falla la lectura de un Blob, ZipError «read-failed» con el nombre del archivo', async () => {
    const broken = new Blob(['x']);
    broken.slice = () => {
      throw new Error('disco');
    };
    await expectZipError(
      createZip([
        { name: 'bien.jpg', data: small() },
        { name: 'roto.jpg', data: broken }
      ]),
      'read-failed',
      /roto\.jpg/
    );
  });

  it('un rechazo asíncrono al leer también se traduce a read-failed', async () => {
    const broken = new Blob(['x']);
    broken.slice = () => ({ arrayBuffer: () => Promise.reject(new Error('lectura')) }) as unknown as Blob;
    await expectZipError(createZip([{ name: 'roto.png', data: broken }]), 'read-failed');
  });

  it('respeta la cancelación: antes de empezar y a mitad de la creación', async () => {
    const controller = new AbortController();
    controller.abort();
    await expectZipError(createZip([{ name: 'a.jpg', data: small() }], { signal: controller.signal }), 'aborted');

    const midway = new AbortController();
    let reads = 0;
    const slow = new Blob(['x']);
    slow.slice = () =>
      ({
        arrayBuffer: async () => {
          reads++;
          midway.abort(); // se cancela mientras se lee la primera
          return new Uint8Array([1]).buffer;
        }
      }) as unknown as Blob;
    await expectZipError(
      createZip(
        [
          { name: 'a.jpg', data: slow },
          { name: 'b.jpg', data: small() }
        ],
        { signal: midway.signal }
      ),
      'aborted'
    );
    expect(reads).toBe(1); // no siguió con la segunda
  });

  it('no modifica los Blob de entrada', async () => {
    const original = jpegBytes(300);
    const blob = blobOf(original, 'image/jpeg');
    await createZip([{ name: 'a.jpg', data: blob }]);
    expect(await toBytes(blob)).toEqual(original);
    expect(blob.size).toBe(300);
  });
});
