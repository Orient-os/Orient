# Common-password blocklist data

ORIENT checks new passwords against `src/core/security/common-passwords.json` locally. There is no service call. The comparison folds NFKC, surrounding whitespace and case for the blocklist only. The original password is used for authentication.

The list keeps ORIENT's original blocked values and adds distinct printable candidates of at least 15 characters from Mark Burnett's public-domain password-frequency corpus, as distributed by SecLists. The source is [the pinned SecLists dataset](https://github.com/danielmiessler/SecLists/blob/5f007371eecc99c4a2c335b806f78cf5fc03cf57/Passwords/Common-Credentials/xato-net-10-million-passwords-1000000.txt). Burnett describes the public-domain dedication in [his release announcement](https://medium.com/xato-security/today-i-am-releasing-ten-million-passwords-b6278bbe7495).

The import uses only candidate strings. It folds them with the same normalization as the runtime, discards invalid UTF-8 and control characters, filters to the supported length range, removes duplicates, excludes entries identified by the repository’s secret scanner, and sorts the result.
