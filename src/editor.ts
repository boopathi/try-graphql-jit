import Codemirror from "codemirror";

import "codemirror/mode/javascript/javascript";
import "codemirror/addon/edit/closebrackets";
import "codemirror-graphql/mode";

export const THEME = "seti";
export const TAB_SIZE = 2;

export function makeEditor(
  el: HTMLElement,
  opts: CodeMirror.EditorConfiguration,
) {
  return {
    el,
    editor: Codemirror(el, { tabSize: TAB_SIZE, theme: THEME, ...opts }),
  };
}

export const defaultSchema = `
type Query {
  product(id: ID!): Product
}

type Product {
  id: ID!
  name: String
  displayPrice: ProductDisplayPrice
}

type ProductDisplayPrice {
  amount: Int!
  currency: String!
  formatted: String
}
`.trim();

export const defaultResolvers = `
const resolvers = {
  Query: {
    product(_, {id}) {
      return Promise.resolve({
        id, name: "Foo"
      })
    }
  },
  Product: {
    displayPrice(product) {
      return Promise.resolve({
        amount: 4598, currency: "EUR",
        formatted: "45.98 €"
      })
    }
  }
}
`.trim();

export const defaultDocument = `
query card($id: ID!) {
  product(id: $id) {
    name
    displayPrice {
      formatted
    }
  }
}
`.trim();

export const defaultVariables = `
{
  "id": "foo"
}
`.trim();
