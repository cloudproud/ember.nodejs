//! A synchronous, single-caller WASM adapter for Ember's SQL parser. JS writes
//! at most 8 KiB; the same buffer returns only the verb and normalized template.
use detect::sql::{self, Dialect};

const LIMIT: usize = 8192;
static mut BUFFER: [u8; LIMIT] = [0; LIMIT];

#[unsafe(no_mangle)]
pub extern "C" fn buffer() -> *mut u8 {
    (&raw mut BUFFER).cast()
}

#[unsafe(no_mangle)]
pub extern "C" fn normalize(len: usize, mysql: bool) -> usize {
    if len == 0 || len > LIMIT {
        return 0;
    }
    let dialect = if mysql { Dialect::Mysql } else { Dialect::Postgresql };
    // SAFETY: this reactor has no shared memory or calls back to JS while parsing.
    let bytes = unsafe { &mut *(&raw mut BUFFER) };
    let Ok(input) = std::str::from_utf8(&bytes[..len]) else { return 0 };
    let Some(operation) = sql::operation(input, dialect) else { return 0 };
    let verb = operation.split_ascii_whitespace().next().unwrap_or_default().as_bytes();
    if verb.len() > 32 {
        return 0;
    }
    let parsed = sql::parse(input, dialect);
    bytes[..verb.len()].copy_from_slice(verb);
    bytes[verb.len()] = 0;
    let start = verb.len() + 1;
    if let Some(statement) = parsed {
        let end = start + statement.template.len();
        if end <= LIMIT {
            bytes[start..end].copy_from_slice(statement.template.as_bytes());
            return end;
        }
    }
    start
}
