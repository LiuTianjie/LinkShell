//! Annex-B access units from a byte stream whose pictures each begin with an access-unit delimiter.

/// What one access unit holds, with the delimiter and filler removed.
pub struct AccessUnit {
    pub data: Vec<u8>,
    pub key: bool,
}

#[derive(Default)]
pub struct Splitter {
    buffer: Vec<u8>,
    scanned: usize,
}

impl Splitter {
    pub fn push(&mut self, chunk: &[u8], mut emit: impl FnMut(AccessUnit)) {
        self.buffer.extend_from_slice(chunk);
        loop {
            // The unit in the buffer starts with its own delimiter: look for the next one after it.
            let from = self.scanned.max(4);
            let Some(found) = find_delimiter(&self.buffer, from) else {
                self.scanned = self.buffer.len().saturating_sub(4);
                return;
            };
            let unit: Vec<u8> = self.buffer.drain(..found).collect();
            self.scanned = 0;
            if let Some(unit) = access_unit(&unit) {
                emit(unit);
            }
        }
    }
}

/// Index of the start code of the next access-unit delimiter at or after `from`.
fn find_delimiter(buffer: &[u8], from: usize) -> Option<usize> {
    let mut i = from;
    while i + 3 < buffer.len() {
        if buffer[i] == 0 && buffer[i + 1] == 0 && buffer[i + 2] == 1 && buffer[i + 3] & 31 == 9 {
            return Some(if i > 0 && buffer[i - 1] == 0 { i - 1 } else { i });
        }
        i += 1;
    }
    None
}

fn nals(unit: &[u8]) -> Vec<&[u8]> {
    let mut starts = Vec::new();
    let mut i = 0;
    while i + 2 < unit.len() {
        if unit[i] == 0 && unit[i + 1] == 0 && unit[i + 2] == 1 {
            starts.push(i + 3);
            i += 3;
        } else {
            i += 1;
        }
    }
    let mut out = Vec::with_capacity(starts.len());
    for (n, &start) in starts.iter().enumerate() {
        let mut end = starts.get(n + 1).map_or(unit.len(), |next| next - 3);
        // A four-byte start code leaves its first zero at the end of the NAL before it.
        while end > start && unit[end - 1] == 0 {
            end -= 1;
        }
        if end > start {
            out.push(&unit[start..end]);
        }
    }
    out
}

fn access_unit(unit: &[u8]) -> Option<AccessUnit> {
    let mut data = Vec::with_capacity(unit.len());
    let (mut key, mut picture) = (false, false);
    for nal in nals(unit) {
        let kind = nal[0] & 31;
        if kind == 9 || kind == 12 {
            continue;
        }
        key |= kind == 5;
        picture |= (1..=5).contains(&kind);
        data.extend_from_slice(&[0, 0, 0, 1]);
        data.extend_from_slice(nal);
    }
    picture.then_some(AccessUnit { data, key })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn nal(kind: u8, body: &[u8]) -> Vec<u8> {
        let mut out = vec![0, 0, 0, 1, kind];
        out.extend_from_slice(body);
        out
    }

    #[test]
    fn splits_at_delimiters_whatever_the_chunk_boundaries() {
        let first = [nal(9, &[0xf0]), nal(0x67, &[1, 2]), nal(0x68, &[3]), nal(0x65, &[4, 5, 6])].concat();
        let second = [nal(9, &[0xf0]), nal(0x41, &[7, 8])].concat();
        let stream = [first, second, nal(9, &[0xf0])].concat();
        for split in 1..stream.len() {
            let mut splitter = Splitter::default();
            let mut units = Vec::new();
            splitter.push(&stream[..split], |unit| units.push(unit));
            splitter.push(&stream[split..], |unit| units.push(unit));
            assert_eq!(units.len(), 2, "split at {split}");
            assert!(units[0].key && !units[1].key);
            assert_eq!(units[0].data, [nal(0x67, &[1, 2]), nal(0x68, &[3]), nal(0x65, &[4, 5, 6])].concat());
            assert_eq!(units[1].data, nal(0x41, &[7, 8]));
        }
    }

    #[test]
    fn leaves_out_units_without_a_picture() {
        let stream = [nal(9, &[0xf0]), nal(0x67, &[1]), nal(9, &[0xf0]), nal(0x41, &[2]), nal(9, &[0xf0])].concat();
        let mut units = Vec::new();
        Splitter::default().push(&stream, |unit| units.push(unit));
        assert_eq!(units.len(), 1);
        assert_eq!(units[0].data, nal(0x41, &[2]));
    }
}
