// Only encrypted Android snapshots use this protocol. A transfer or other
// financial command must never be split up or retried here.
const SIZE = 1024;
export const unconfirmedSlice = Symbol('unconfirmedSlice');

export async function uploadEncryptedSlices(box, expected, { send, readBack, progress, failure }) {
  const { iv, ciphertext } = box;
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(ciphertext));
  const digest = Array.from(new Uint8Array(hash), x => x.toString(16).padStart(2, '0')).join('');
  const count = Math.ceil(ciphertext.length / SIZE);
  for (let index = 0; index < count; index++) {
    const args = { p_expected: expected, p_iv: iv, p_digest: digest, p_index: index,
      p_total: ciphertext.length, p_chunk: ciphertext.slice(index * SIZE, (index + 1) * SIZE) };
    const last = index + 1 === count;
    const position = (index + 1) + ' из ' + count;
    progress('Отправка данных · ' + position);
    let result = await send(args);
    if (!last && result === unconfirmedSlice) {
      // The server acknowledges the identical latest nonfinal slice without
      // appending it twice, including at the end of an 8192-character block.
      progress('Повторная отправка · ' + position);
      await new Promise(resolve => setTimeout(resolve, 350));
      result = await send(args);
    }
    if (result === 0) return 0; // Conflict. Re-read and merge before a new upload.
    if (!last && result === -1) continue;
    if (last && result === expected + 1) return result;
    if (last && result === unconfirmedSlice) {
      // The final request may already have committed. Verify the exact encrypted
      // copy, not just a revision another device could have written.
      progress('Проверяем запись в облаке');
      const row = await readBack();
      if (row?.rev === expected + 1 && row.data?.v === box.v && row.data?.alg === box.alg &&
          row.data?.iv === iv && row.data?.ciphertext === ciphertext) return row.rev;
      if (row?.rev > expected) return 0;
    }
    throw failure('Не удалось подтвердить отправку части ' + position + '. Локальные операции сохранены.');
  }
  throw failure('Не удалось подготовить данные для отправки.');
}
