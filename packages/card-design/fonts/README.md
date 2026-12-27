# Bundled card fonts

Used by the card renderer (`apps/worker/src/card-fonts.ts`, ADR 0052). The files are read from disk and embedded in the card;
nothing is fetched at run time.

- **Source:** the npm packages `@fontsource/<id>`, files `files/<id>-<subset>-<400|700>-normal.woff2`, renamed only (without
  `-normal`), otherwise unmodified. Each package was checked against the registry's SHA-512 integrity value.
- **Licence:** SIL Open Font License 1.1 for every family; the licence text from the same package is in `<id>/LICENSE`.
- **Versions:** montserrat 6.0.1, inter 6.0.1, roboto 6.0.1, lato 6.0.1, open-sans 6.0.1, poppins 6.0.0, noto-sans 6.0.1, merriweather 6.0.1, playfair-display 6.0.1, amiri 6.0.0.
- **To update:** download a pinned version, check its integrity value, replace the files and the licence, and update this table.

| File | Bytes | SHA-256 |
|---|---|---|
| `montserrat/montserrat-latin-400.woff2` | 19684 | `6745f7fec001b6f598e4ad20671feda573ddb3f2a896fb4c76510694a15f84be` |
| `montserrat/montserrat-latin-700.woff2` | 19812 | `6f44ae0ce53291b47bc21d27027c99148c4d0bf7d49647b2019534bb54039beb` |
| `montserrat/montserrat-latin-ext-400.woff2` | 29476 | `ac4bda908f9068cd8c20da7fb7247cbe89809f5f4810636c7da1c4a0b2ac9ac0` |
| `montserrat/montserrat-latin-ext-700.woff2` | 30496 | `2c84e503b5b0c985c5e6ae7ae595f9e09ba14938d27db63366f4a7487309ffd5` |
| `inter/inter-latin-400.woff2` | 23184 | `08cda4409b33df8ec06d085f3fba5631df7721043a255907dfbd26de967c59e2` |
| `inter/inter-latin-700.woff2` | 24052 | `52af81b8b4b053f3d412158c5d72ea148a654d3963d44196546112f074c92840` |
| `inter/inter-latin-ext-400.woff2` | 31544 | `584414dc31341ed8443277f6aedcde91ed2b55d19b97604418747b7a5f7d07f5` |
| `inter/inter-latin-ext-700.woff2` | 32716 | `725e30dadbffb59ee2a6bea8930ea333ffc079fbba81c087b295ae70f4e8ab02` |
| `roboto/roboto-latin-400.woff2` | 23568 | `ba5cc167bf9f30deb3f10f15d9290dc4c6f3e9036047b3b9951d9d215a7785f3` |
| `roboto/roboto-latin-700.woff2` | 23924 | `9f1ef6823cd79c7dfe36166ae08adc3d37bf85ed0736cdc7bedf9373d600761f` |
| `roboto/roboto-latin-ext-400.woff2` | 14988 | `a4e8c6b66ba0340a40b2e46e87ff7495c0ab43e2281d9bbd451d923717e25e6a` |
| `roboto/roboto-latin-ext-700.woff2` | 15300 | `cde3394802b974206777d494d6d5493d6dcbb85f16819b05293f375e5859a3af` |
| `lato/lato-latin-400.woff2` | 38604 | `8caf9b978826871f90d07a710007e9bc4272852081e3fb97f65f4a5e3ae2eae8` |
| `lato/lato-latin-700.woff2` | 37100 | `d5cb5af3c87590892b01ecb8f9b9573ef3ae5d4c412e22209fc52c5935386ac8` |
| `lato/lato-latin-ext-400.woff2` | 79476 | `9b294adecec00b1f726b4f845bc1f12e53cc987ee592e97d81046f9f187f3683` |
| `lato/lato-latin-ext-700.woff2` | 79468 | `de1d0def72e913b9183a827b1ecf9de1031496657cf4eed5cc57921841806b05` |
| `open-sans/open-sans-latin-400.woff2` | 20208 | `34c7d35d832bd27f7ee98a3b11fb9131eba25fdf509c93b97f22137e346787b6` |
| `open-sans/open-sans-latin-700.woff2` | 19660 | `edee178e64a7374e3e2e4d4a35a21b4d598dffa038b5ae5ac19e793348f233c7` |
| `open-sans/open-sans-latin-ext-400.woff2` | 14372 | `57acc384e96c3932b132c114b4420ff5a017e7e7bfa07c8e52586303d16523e3` |
| `open-sans/open-sans-latin-ext-700.woff2` | 13988 | `34fe949eeb21198f0df6441847b6d637fd303f236333a96c599da1a7259be0e4` |
| `poppins/poppins-latin-400.woff2` | 7552 | `cf389bd7676987d73945cc6537a8284a5111ab565414a7e73bf93c7bdfc84092` |
| `poppins/poppins-latin-700.woff2` | 7448 | `7a3e458978c7f2e88f1d5bbaa180bcb8f11090a6bf8983f473e272ec96fa9c1b` |
| `poppins/poppins-latin-ext-400.woff2` | 4932 | `6d6c9b1a40e74ac615319a46399bd40a74b95fd9f5a8c11238245ed6508ba83d` |
| `poppins/poppins-latin-ext-700.woff2` | 4760 | `0a8eb0ab44f54f2d9097061c7d2351fe008c0a49dfd3f59df113efc4815d0636` |
| `noto-sans/noto-sans-latin-400.woff2` | 14960 | `d45f9877a2ab298169bc06d3b171b947b385be336947bb6d3e255346b95a6b26` |
| `noto-sans/noto-sans-latin-700.woff2` | 15752 | `3331db02051f680c32313ad74e7676ad908e85e3797d0c1daa456a1067839a13` |
| `noto-sans/noto-sans-latin-ext-400.woff2` | 51972 | `ea3a715f2e5261f535b3663867657820e88e951b8cbad8c7dd358cbc27ff26b0` |
| `noto-sans/noto-sans-latin-ext-700.woff2` | 55452 | `849bdc8578d80fdf5177f1df35f79fa01ebfa1359541822848f1b1f3aa07cc76` |
| `noto-sans/noto-sans-cyrillic-400.woff2` | 6700 | `0296b460c49b430704b415d09918f820762ac65aa3320c241f72a85be838932e` |
| `noto-sans/noto-sans-cyrillic-700.woff2` | 6908 | `61e9050d1c1f5c0a19609b5d79398ab92a24018a804dbf2c22cad8df598b6b51` |
| `noto-sans/noto-sans-greek-400.woff2` | 7292 | `c37349962313ee379aaeef6225869039471f6afa4439a32ac6583e92892da7bb` |
| `noto-sans/noto-sans-greek-700.woff2` | 7452 | `6cfa7da0de07adec3550fab572697bf058bc3cbbb3eabd39b48bdeb59e46b74a` |
| `merriweather/merriweather-latin-400.woff2` | 57464 | `8d9d4a9a0c52f626d94a20ba1fa8cb94e8677271a3af7ec6e2367729430b54c3` |
| `merriweather/merriweather-latin-700.woff2` | 57268 | `7f0a2f61de1c7a04967f4b64e6f3845f88c57c94b5b6e6d3d0620ccbe70cfa78` |
| `merriweather/merriweather-latin-ext-400.woff2` | 39256 | `5a1da2817849895523c54675601ab2b01297a27267f08db9b296830d65c0b083` |
| `merriweather/merriweather-latin-ext-700.woff2` | 39444 | `efc88d70ad0b06196adc6fa34e452ebd911e10037de50c75f547190c44a60d0f` |
| `playfair-display/playfair-display-latin-400.woff2` | 21848 | `b50864b985d99f29ce61ecda68ed7a41ae1b19d6e36b2bb1ef5f069f727c4d8f` |
| `playfair-display/playfair-display-latin-700.woff2` | 23096 | `94e9c7642c4b32e1b7083e7393dc233a882035e3c8d67c50f80ffdc8b95be174` |
| `playfair-display/playfair-display-latin-ext-400.woff2` | 11260 | `dfdb0d9a51802d4b9b82f831602be8fee667f88edd5e96a47adbcb23d9d89509` |
| `playfair-display/playfair-display-latin-ext-700.woff2` | 11844 | `50938a4466d64a266882e47784aa111d0888af45602cc8a5a86f7798e487ded6` |
| `amiri/amiri-latin-400.woff2` | 19544 | `ed50ed5b29577eb2c939db01f77ec7c6bec3e46d7a01bf47c1a1b4e5262132ce` |
| `amiri/amiri-latin-700.woff2` | 20248 | `b5f28ed7c830b01acdc7a469572f74f08389f5a3447728b2afaef10ace7a2941` |
| `amiri/amiri-arabic-400.woff2` | 108316 | `e570f3fd5215a0b96f62231f894c918c9b9532bb447cfff97ac323a9d78cd916` |
| `amiri/amiri-arabic-700.woff2` | 99788 | `5e615c1770369a823f4f02880bc3fdb0d92d06627cc0a408882c210e9f3adc2e` |
