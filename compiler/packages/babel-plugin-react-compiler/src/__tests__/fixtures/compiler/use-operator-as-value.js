import {use} from 'react';

const FirstCell = React.createContext(null);
const SecondCell = React.createContext(null);
const Cells = React.createContext([FirstCell, SecondCell]);

function Table({table}) {
  const reads = {read: use};
  return (
    <ul>
      {use(table)
        .map(reads.read)
        .map(store => {
          return <Cell key={store.id} store={store} />;
        })}
    </ul>
  );
}

function Cell({store}) {
  return <li>{store.name}</li>;
}

function App({name}) {
  return (
    <FirstCell.Provider value={{id: 1, name}}>
      <SecondCell.Provider value={{id: 2, name: 'fixed'}}>
        <Table table={Cells} />
      </SecondCell.Provider>
    </FirstCell.Provider>
  );
}

export const FIXTURE_ENTRYPOINT = {
  fn: App,
  params: [{name: 'A'}],
  sequentialRenders: [{name: 'A'}, {name: 'B'}, {name: 'C'}],
};
