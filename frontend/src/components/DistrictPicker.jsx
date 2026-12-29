/** The one place where the working district is chosen, for the map and for training. */
export default function DistrictPicker({ districts, value, onChange, id, allLabel = 'All Sindh', disabled }) {
  const names = (districts?.features || []).map((f) => f.properties.district_name).sort();
  return (
    <select id={id} value={value || ''} onChange={(e) => onChange(e.target.value || null)} disabled={disabled}>
      <option value="">{allLabel}</option>
      {names.map((name) => (
        <option key={name} value={name}>{name}</option>
      ))}
    </select>
  );
}
