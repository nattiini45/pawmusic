// The tracks Solo can play in every filled column: tracks of the song that each column holds.
// A column whose tracks are not limited (the current song) is null; a column not yet known holds none.
export function soloChoices(songTracks, columns) {
  return songTracks.filter((track) => columns.every((tracks) => !tracks || tracks.includes(track)));
}
