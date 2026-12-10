pub mod bmff;
pub mod c608;
pub mod cenc;
pub mod crypto;
pub mod defrag;
pub mod frag;
pub mod mv;
pub mod playready;
pub mod readahead;
pub mod widevine;
pub mod wasm_bindings;

#[cfg(test)]
mod testutil;

use std::fmt;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Error(String);

impl Error {
    pub fn new(msg: &str) -> Error {
        Error(msg.to_owned())
    }

    pub fn msg(msg: String) -> Error {
        Error(msg)
    }

    pub fn context(self, what: &str) -> Error {
        Error(format!("{what}: {}", self.0))
    }
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for Error {}

pub type Result<T> = std::result::Result<T, Error>;

#[macro_export]
macro_rules! bail {
    ($($arg:tt)*) => { return Err($crate::Error::msg(format!($($arg)*))) };
}
