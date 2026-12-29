// Paper 26.4.1 stores a four-int UUID in compressed NBT.
export const metadata = Buffer.from(
  '0a000003000b4461746156657273696f6e000014150a0004646174610b00047575696400000004' +
  '111111111111411181111111111111110000', 'hex',
)
export const level = Buffer.from([10, 0, 0, 0])
function save(nbt: Buffer) {
  const octal = [...nbt].map(byte => '\\' + byte.toString(8).padStart(3, '0')).join('')
  return `printf '${octal}' | gzip`
}

export const overworld = 'world/dimensions/minecraft/overworld'
export const boot = `
test "$3" = "-jar"
test -s "$4"
test "$5" = "--nogui"
test "$6" = "--nojline"
test ! -e plugins
test ! -e world
test "$(cat eula.txt)" = eula=true
grep -qx 'server-ip=127.0.0.1' server.properties
grep -qx 'server-port=0' server.properties
grep -qx 'white-list=true' server.properties
test -s config/paper-global.yml
echo initialized >> "$0.calls"
mkdir -p plugins logs world/players/data ${overworld}/data/paper ${overworld}/data/minecraft ${overworld}/region
touch plugins/Test.jar logs/latest.log world/players/data/test.dat world/uid.dat world/session.lock
${save(metadata)} > ${overworld}/data/paper/metadata.dat
${save(level)} > ${overworld}/data/minecraft/world_gen_settings.dat
${save(level)} > ${overworld}/data/paper/level_overrides.dat
echo '[12:34:56 INFO]: Done (0.42s)! For help, type "help"'
read -r command
test "$command" = stop
echo '[12:34:56 INFO]: Saving worlds'
${save(level)} > world/level.dat
echo chunks > ${overworld}/region/r.0.0.mca
`
